// Punto aperto 5 (pa-2, 11/12/2026): `cluster admit` richiede il back-check (§19.14: «ogni item digerito passa il back-check
// prima del validatore»). Prima admit non lo eseguiva né lo verificava: una bozza con un'affermazione che il testo citato
// non dice (o che cita unità inesistenti) entrava in kb/ clusterizzata. Ora admit esegue il back-check T0 sulle bozze del
// digester e sugli item che citano unità: bloccato ⇒ rifiuto con il motivo (nessuna DEC, evento admit-denied). In un lotto
// (`admit <CL> <item> <item>…`) i non ammessi sono riportati con il motivo e gli altri proseguono (exit 2, parziale).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { openDb } from "../../scripts/kb/db.mjs";
import { admit, admitBatch, AdmissionError } from "../../scripts/kb/cluster.mjs";
import { upsertUnits } from "../../scripts/kb/units.mjs";
import { reindex } from "../../scripts/kb/reindex.mjs";
import { cleanEnv } from "../helpers/hook-env.mjs";

const CLI = fileURLToPath(new URL("../../scripts/kb/cluster.mjs", import.meta.url));
const FACETS = { F1: "doc-cliente-utente", F4: "struttura-dati", F5: "saas-core", F6: [], F7: "sap-ecc", F8: "specifica", F9: "ripetitiva", F10: "R1",
  F11: "deterministico", F12: "digerito", F13: { verified_at: "2026-11-18", release: "ignota" }, F15: "d'uso" };
const UNIT = { id: "U.DOC0013.0039", doc: "C.ACME.XSC.DOC.0013", type: "regola", hash: "h39", lang: "it",
  context: { section: "2. CASISTICHE DI CHECK BASELINE (Check.xlsx)", section_path: "2", chapter: "2" },
  text: "2) le colonne di country e anno/mese sono valorizzate correttamente | (automatizzato) | verificare che ROW_TYPE sia uguale tra PPR e Collaboration." };
const draft = (n, over = {}) => ({ id: `C.ACME.XSC.FLD.${n}`, type: "FLD", title: "Colonna country del file Check Item vs PPR",
  summary: "Colonna country del file di check baseline: deve essere valorizzata correttamente.", document: "Check Item vs PPR", label: { it: "country" },
  section: "casistiche di check baseline", field_type: "text", mandatory: { kind: "always" }, custom: false,
  facets: { ...FACETS }, sources: [{ unit: "U.DOC0013.0039", attributes: ["document", "section", "mandatory", "custom"] }], ...over });
// un numero che il testo citato non dice: affermazione non supportata ⇒ back-check bloccato
const UNSUPPORTED = { mandatory: { kind: "conditional", when: "anno 2019" } };

function workspace(drafts) {
  const ws = mkdtempSync(join(tmpdir(), "jvc-admit-bc-"));
  const root = join(ws, "customers", "ACME");
  const dig = join(root, "_inbox", "XSC", "digested");
  mkdirSync(dig, { recursive: true });
  for (const d of drafts) writeFileSync(join(dig, `${d.id}.yaml`), YAML.stringify(d));
  const dbFile = join(root, "knowledge.db");
  const db = openDb(dbFile);
  upsertUnits(db, [UNIT]);
  db.close();
  return { ws, root, dig, dbFile };
}

test("bozza con un'affermazione non supportata: admit la rifiuta con il motivo del back-check, niente DEC né file in kb/", () => {
  const { root, dbFile } = workspace([draft("0001", UNSUPPORTED)]);
  const db = openDb(dbFile);
  try {
    assert.throws(() => admit(db, "CL-FLD-MAND-001", "C.ACME.XSC.FLD.0001", { root }), (e) => e instanceof AdmissionError
      && e.verdict === "bloccato" && e.rule === "backcheck:non-supportata" && e.criterion === "mandatory"
      && /back-check non superato/.test(e.message) && /mandatory/.test(e.message) && e.backcheck?.outcome === "bloccato");
    assert.equal(db.prepare("select count(*) n from decisions").get().n, 0, "DT-005 non si valuta: il back-check viene prima del validatore");
    assert.equal(db.prepare("select count(*) n from cluster_members").get().n, 0);
    assert.equal(existsSync(join(root, "kb", "scopes", "XSC", "fields", "C.ACME.XSC.FLD.0001.yaml")), false);
    const ev = db.prepare("select op, reason from cluster_events where item_code='C.ACME.XSC.FLD.0001'").get();
    assert.equal(ev.op, "admit-denied");
    assert.match(ev.reason, /back-check non superato: mandatory/);
  } finally { db.close(); }
});

test("bozza che cita un'unità inesistente: bloccata; bozza supportata: ammessa con l'esito del back-check (e la revisione)", () => {
  const { root, dbFile } = workspace([draft("0001", { sources: [{ unit: "U.DOC0099.0001", attributes: ["document", "section", "mandatory", "custom"] }] }), draft("0002")]);
  const db = openDb(dbFile);
  try {
    assert.throws(() => admit(db, "CL-FLD-MAND-001", "C.ACME.XSC.FLD.0001", { root }), (e) => e.verdict === "bloccato" && /unità citate inesistenti/.test(e.message));
    const r = admit(db, "CL-FLD-MAND-001", "C.ACME.XSC.FLD.0002", { root });
    assert.equal(r.verdict, "ammesso");
    assert.equal(r.backcheck.outcome, "passa");
    assert.ok(r.backcheck.review.includes("mandatory"), "il parziale da rivedere resta visibile");
  } finally { db.close(); }
});

test("item già in kb/ senza unità citate e non digerito da documenti (validato): back-check non applicabile, admit come prima", () => {
  const root = mkdtempSync(join(tmpdir(), "jvc-admit-kb-"));
  const dir = join(root, "kb", "scopes", "ADM", "items");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "C.ACME.ADM.CFG.0001.yaml"), YAML.stringify({ id: "C.ACME.ADM.CFG.0001", type: "CFG", title: "Item", summary: "Item di prova.", sources: [{ doc: "t" }],
    classification: { cfg_area: "005" }, facets: { ...FACETS, F4: "oggetto-config", F6: ["indirect"], F9: "periodica", F10: "R2", F12: "validato", F15: "tecnica" } }));
  reindex(root, join(root, "knowledge.db"));
  const db = openDb(join(root, "knowledge.db"));
  try {
    const r = admit(db, "CL-CFG-005", "C.ACME.ADM.CFG.0001", { root });
    assert.equal(r.verdict, "ammesso");
    assert.equal(r.backcheck.outcome, "non applicabile");
  } finally { db.close(); }
});

test("lotto: i non ammessi (back-check, criterio, inesistente) sono riportati con il motivo, gli altri entrano; CLI exit 2 parziale", () => {
  const { root, dbFile, ws } = workspace([draft("0001"), draft("0002", UNSUPPORTED), draft("0003"), draft("0004", { mandatory: { kind: "never" } })]);
  const db = openDb(dbFile);
  try {
    const r = admitBatch(db, "CL-FLD-MAND-001", ["C.ACME.XSC.FLD.0001", "C.ACME.XSC.FLD.0002"], { root });
    assert.equal(r.ok, false);
    assert.equal(r.partial, true);
    assert.deepEqual(r.admitted.map((x) => x.item), ["C.ACME.XSC.FLD.0001"]);
    assert.equal(r.not_admitted[0].item, "C.ACME.XSC.FLD.0002");
    assert.equal(r.not_admitted[0].verdict, "bloccato");
    assert.match(r.not_admitted[0].reason, /back-check non superato/);
  } finally { db.close(); }
  const cli = (...items) => spawnSync(process.execPath, [CLI, "admit", "CL-FLD-MAND-001", ...items, "--customer", "ACME", "--db", dbFile, "--json"], { encoding: "utf8", env: cleanEnv({ JVC_WORKSPACE: ws }) });
  const p = cli("C.ACME.XSC.FLD.0003", "C.ACME.XSC.FLD.0004", "C.ACME.XSC.FLD.0009");
  assert.equal(p.status, 2, p.stdout + p.stderr);
  const out = JSON.parse(p.stdout);
  assert.deepEqual([out.ok, out.partial], [false, true]);
  assert.deepEqual(out.admitted.map((x) => x.item), ["C.ACME.XSC.FLD.0003"]);
  const why = Object.fromEntries(out.not_admitted.map((x) => [x.item, x]));
  assert.equal(why["C.ACME.XSC.FLD.0004"].verdict, "rigettato", "DT-005: kind never non entra in CL-FLD-MAND-001");
  assert.ok(why["C.ACME.XSC.FLD.0004"].dec_code, "il rigetto di DT-005 ha la sua DEC");
  assert.match(why["C.ACME.XSC.FLD.0009"].reason, /item inesistente/);
  // un solo item bloccato: exit 3 di policy, con l'esito del back-check
  const s = cli("C.ACME.XSC.FLD.0002");
  assert.equal(s.status, 3, s.stdout);
  const so = JSON.parse(s.stdout);
  assert.equal(so.verdict, "bloccato");
  assert.equal(so.backcheck.outcome, "bloccato");
  // un lotto tutto ammesso: exit 0
  const { dbFile: f2, ws: ws2 } = workspace([draft("0001"), draft("0003")]);
  const all = spawnSync(process.execPath, [CLI, "admit", "CL-FLD-MAND-001", "C.ACME.XSC.FLD.0001", "C.ACME.XSC.FLD.0003", "--customer", "ACME", "--db", f2, "--json"], { encoding: "utf8", env: cleanEnv({ JVC_WORKSPACE: ws2 }) });
  assert.equal(all.status, 0, all.stdout + all.stderr);
  assert.equal(JSON.parse(all.stdout).admitted.length, 2);
});
