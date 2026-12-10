// Punto 9 del piano velocità/stabilità (10/12/2026): le ottimizzazioni di atlas-build e dell'indice dell'Atlas non cambiano
// l'esito. Ogni prova confronta il percorso ottimizzato con quello di prima sugli stessi dati.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeDraft, enrichField } from "../../scripts/kb/atlas-write.mjs";
import { openDb } from "../../scripts/kb/db.mjs";
import { secretEnv } from "../../scripts/chrome/redact.mjs";
import { atlasIndex, resolveSel, ATLAS_TRUST_MS } from "../../scripts/chrome/atlas.mjs";
import { writeFileAtomic } from "../../hooks/lib/fsx.mjs";

function ws() {
  const w = mkdtempSync(join(tmpdir(), "atlasperf-"));
  mkdirSync(join(w, "customers", "ACME"), { recursive: true });
  return w;
}
const SECRET = "Zq9vT3kLm8Wx";
const draft = (n) => ({
  page: { url: `https://acme-pre.jaggaer.com/po/new?k=${SECRET}&n=${n}`, signature: `/po/new${n}#nuovo-ordine`, title: `Nuovo ordine ${n}` },
  items: [
    { type: "SEL", label: `Ordini ${n}`, role: "link" },
    { type: "SEL", label: "Salva", role: "button" },
    { type: "FLD", label: "Divisa", document: "Ordine", section: "Testata", field_type: "list", options: ["EUR", `USD ${SECRET}`] },
  ],
});
const files = (w) => {
  const root = join(w, "customers", "ACME", "kb", "scopes", "P2P");
  const out = {};
  for (const d of ["selectors", "fields"]) for (const f of readdirSync(join(root, d))) out[`${d}/${f}`] = readFileSync(join(root, d, f), "utf8");
  return out;
};

test("(a)+(b) connessione al DB e secretEnv condivisi ⇒ stessi codici, stessi doppioni, stessi file, stessa redazione; la connessione condivisa resta aperta", () => {
  process.env.JVC_TEST_TOKEN = SECRET;
  try {
    const a = ws();
    const b = ws();
    const prima = [1, 2, 1].map((n) => writeDraft({ ws: a, customer: "ACME", scope: "P2P", draft: draft(n), tolerant: true }));
    const prima2 = enrichField({ ws: a, customer: "ACME", scope: "P2P", code: "C.ACME.P2P.FLD.0001", options: ["CHF", SECRET] });
    const db = openDb(join(b, "customers", "ACME", "knowledge.db"));
    const env = secretEnv();
    let dopo;
    let dopo2;
    try {
      dopo = [1, 2, 1].map((n) => writeDraft({ ws: b, customer: "ACME", scope: "P2P", draft: draft(n), tolerant: true, db, env }));
      dopo2 = enrichField({ ws: b, customer: "ACME", scope: "P2P", code: "C.ACME.P2P.FLD.0001", options: ["CHF", SECRET], db, env });
      assert.equal(db.prepare("select count(*) as n from items").get().n, 5, "la connessione condivisa è ancora aperta e vede le scritture");
    } finally { db.close(); }
    assert.deepEqual(dopo, prima);
    assert.equal(dopo2, prima2);
    assert.equal(prima2, true);
    assert.deepEqual(prima.map((r) => r.written.length), [3, 2, 0], "seconda pagina: link e Salva della nuova pagina (SEL per pagina), campo già noto; terza = doppioni");
    const fa = files(a);
    assert.deepEqual(files(b), fa);
    assert.ok(Object.values(fa).every((t) => !t.includes(SECRET)), "il segreto dell'ambiente è redatto in entrambi i percorsi");
  } finally { delete process.env.JVC_TEST_TOKEN; }
});

// Oracolo: lettura completa senza cache, file per file, nell'ordine di readdir (come la lettura di prima)
const fullRead = (w) => {
  const dir = join(w, "customers", "ACME", "kb", "scopes", "P2P", "selectors");
  return readdirSync(dir).filter((f) => f.endsWith(".yaml")).map((f) => resolveSel(w, f.slice(0, -5), "ACME")).filter(Boolean);
};

test("(d) atlasIndex incrementale: voci identiche alla lettura completa; aggiunte, rimozioni e sostituzioni per rinomina viste subito; riscrittura sul posto entro la finestra di fiducia", () => {
  const w = ws();
  const selDir = join(w, "customers", "ACME", "kb", "scopes", "P2P", "selectors");
  writeDraft({ ws: w, customer: "ACME", scope: "P2P", draft: draft(1), tolerant: true });
  writeDraft({ ws: w, customer: "ACME", scope: "P2P", draft: draft(2), tolerant: true });
  let t = Date.now();
  const idx = () => atlasIndex(w, "ACME", "P2P", { now: t });
  assert.deepEqual(idx(), fullRead(w), "prima lettura (verifica completa)");
  assert.deepEqual(idx(), fullRead(w), "seconda lettura (dalla cache, senza stat per file)");
  writeDraft({ ws: w, customer: "ACME", scope: "P2P", draft: draft(3), tolerant: true });
  assert.equal(idx().length, 6);
  assert.deepEqual(idx(), fullRead(w), "file aggiunti");
  rmSync(join(selDir, "C.ACME.P2P.SEL.0002.yaml"));
  assert.deepEqual(idx(), fullRead(w), "file tolto");
  const f1 = join(selDir, "C.ACME.P2P.SEL.0001.yaml");
  writeFileAtomic(f1, readFileSync(f1, "utf8").replace(/label: .*/, "label: Ordini rinominato"));
  assert.equal(idx().find((e) => e.code === "C.ACME.P2P.SEL.0001").label, "Ordini rinominato", "sostituzione atomica (rinomina) vista subito");
  assert.deepEqual(idx(), fullRead(w));
  writeFileSync(f1, readFileSync(f1, "utf8").replace(/label: .*/, "label: Ordini sul posto"));
  assert.ok(["Ordini rinominato", "Ordini sul posto"].includes(idx().find((e) => e.code === "C.ACME.P2P.SEL.0001").label), "entro la finestra: vecchia o nuova");
  assert.deepEqual(atlasIndex(w, "ACME", "P2P", { trustMs: 0 }), fullRead(w), "trustMs 0: sempre la verifica completa");
  t += ATLAS_TRUST_MS;
  assert.deepEqual(idx(), fullRead(w), "dopo la finestra: verifica completa");
  assert.equal(idx().find((e) => e.code === "C.ACME.P2P.SEL.0001").label, "Ordini sul posto");
});
