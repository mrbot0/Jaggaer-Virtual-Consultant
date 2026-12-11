// Punto aperto 4 (pa-2, 11/12/2026): `kb epistemic <codice>` su un codice nuovo — appena ammesso o senza storia — è un
// caso valido (exit 0, profilo vuoto, «nessuna storia»); l'errore (exit 1) resta per i codici non validi o inesistenti.
// Prima: un item appena ammesso di un tipo senza attributi attesi (RUL, TPL, GLS, INV, CAP, PSP…: 19 tipi su 40 in
// schemas/expected-attributes.yaml) usciva con 1 («il tipo X non ha attributi attesi»), e così la bozza del digester
// senza copertura registrata («soggetto non trovato»).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openDb } from "../../scripts/kb/db.mjs";
import { subjectProfile } from "../../scripts/kb/coverage-report.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const insertItem = (db, code, type, status = "clusterizzato") => db.prepare("insert into items(code, level, customer, scope, type, title, summary, facets, status, path, hash, updated_at) values (?, ?, ?, ?, ?, 't', 's', '{}', ?, 'p', 'h', 'now')")
  .run(code, code[0], code.split(".")[1], code.split(".")[2], type, status);

function workspace() {
  const ws = mkdtempSync(join(tmpdir(), "jvc-epi-nuovo-"));
  const cust = join(ws, "customers", "ACME");
  mkdirSync(join(cust, "_inbox", "XSC", "digested"), { recursive: true });
  const file = join(cust, "knowledge.db");
  const db = openDb(file);
  insertItem(db, "C.ACME.XSC.RUL.0001", "RUL");          // appena ammesso, tipo senza attributi attesi
  insertItem(db, "C.ACME.XSC.FLD.0001", "FLD");          // appena ammesso, senza copertura né EPI
  db.close();
  // bozza del digester senza copertura registrata (record-answers non ancora eseguito)
  writeFileSync(join(cust, "_inbox", "XSC", "digested", "C.ACME.XSC.CFG.0003.yaml"), "id: C.ACME.XSC.CFG.0003\ntype: CFG\n");
  return { ws, cust, file };
}
const cli = (file, code) => spawnSync(process.execPath, [join(ROOT, "scripts/kb/kb.mjs"), "epistemic", code, "--db", file, "--json"], { encoding: "utf8" });

test("item appena ammesso di un tipo senza attributi attesi: profilo vuoto, «nessuna storia», niente errore", () => {
  const { file } = workspace();
  const db = openDb(file);
  try {
    const p = subjectProfile(db, "C.ACME.XSC.RUL.0001");
    assert.equal(p.status, "clusterizzato");
    assert.equal(p.shape, null, "nessuna forma epistemica da misurare");
    assert.deepEqual(p.gaps, []);
    assert.equal(p.history, "nessuna storia");
    assert.match(p.next, /nessun attributo atteso/);
  } finally { db.close(); }
  const r = cli(file, "C.ACME.XSC.RUL.0001");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.subject.history, "nessuna storia");
  const t = spawnSync(process.execPath, [join(ROOT, "scripts/kb/kb.mjs"), "epistemic", "C.ACME.XSC.RUL.0001", "--db", file], { encoding: "utf8" });
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /nessuna storia/);
});

test("item appena ammesso senza copertura (tipo con attributi attesi): ignoto con tutti i gap e «nessuna storia», exit 0", () => {
  const { file } = workspace();
  const r = cli(file, "C.ACME.XSC.FLD.0001");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const s = JSON.parse(r.stdout).subject;
  assert.equal(s.shape, "ignoto");
  assert.equal(s.source, "nessuna");
  assert.equal(s.history, "nessuna storia");
  assert.ok(s.gaps.length > 0);
});

test("bozza del digester senza copertura registrata: «in digestione», nessuna storia, exit 0", () => {
  const { cust, file } = workspace();
  const db = openDb(file);
  try {
    const p = subjectProfile(db, "C.ACME.XSC.CFG.0003", { root: cust });
    assert.equal(p.status, "in digestione");
    assert.equal(p.shape, "ignoto");
    assert.equal(p.history, "nessuna storia");
    assert.equal(p.gaps.length, 7);
    // senza la cartella del cliente la bozza non si vede: resta non trovato
    assert.throws(() => subjectProfile(db, "C.ACME.XSC.CFG.0003"), /non trovato/);
  } finally { db.close(); }
  const r = cli(file, "C.ACME.XSC.CFG.0003");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).subject.status, "in digestione");
});

test("codici non validi o inesistenti: exit 1 con il motivo", () => {
  const { file } = workspace();
  for (const bad of ["XYZ", "C.ACME.XSC.FLD", "C.ACME.XSC.ZZZ.0001", "C.ACME.QQQ.FLD.0001"]) {
    const r = cli(file, bad);
    assert.equal(r.status, 1, `${bad}: ${r.stdout}`);
    assert.match(JSON.parse(r.stdout).error, /codice non valido/, bad);
  }
  const r = cli(file, "C.ACME.XSC.FLD.0009");
  assert.equal(r.status, 1);
  assert.match(JSON.parse(r.stdout).error, /soggetto non trovato/);
});
