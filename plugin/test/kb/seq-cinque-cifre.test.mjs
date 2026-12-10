// 10/12/2026 (piano velocità e stabilità, punto 5): su una copia di AVVA lo scope ADM ha 9860 SEL e atlas-build arrivava a
// C.AVVA.ADM.SEL.10000, rifiutato da ogni validatore («non valido per il registro»: 278 SEL persi a ogni esecuzione). Il SEQ
// passa a 5 cifre in modo compatibile: 0001–9999 restano a 4 cifre (zeri iniziali, codici esistenti invariati), poi
// 10000–99999 senza zeri iniziali; il massimo e il prossimo codice sono numerici (non i primi 4 caratteri né l'ordine
// lessicografico, che metterebbe SEL.10000 prima di SEL.2000).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import YAML from "yaml";
import { parseCode, isValidCode, compareCodes, SEQ_RE_SOURCE } from "../../scripts/kb/codes.mjs";
import { openDb } from "../../scripts/kb/db.mjs";
import { assignSeq, formatCode, nextCodes } from "../../scripts/kb/assign-seq.mjs";
import { writeDraft } from "../../scripts/kb/atlas-write.mjs";
import { validateItem } from "../../scripts/kb/validate-schema.mjs";
import { validateCodes } from "../../scripts/kb/validate-codes.mjs";
import { find } from "../../scripts/kb/find.mjs";
import { ITEM_CODE_RE } from "../../scripts/kb/registries.mjs";
import { CODE_RE } from "../../scripts/lib/kb-items.mjs";
import { SEL_RE, selFile, resolveSel, atlasIndex, fieldSensitivity } from "../../scripts/chrome/atlas.mjs";
import { readSel } from "../../hooks/lib/guards/plan-step.mjs";
import { snapshotCovers } from "../../hooks/lib/guards/config-scope.mjs";
import validateSession from "../../hooks/lib/generated/session-validate.mjs";

const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const ins = (db, code, { weight = 0.5 } = {}) => {
  const p = parseCode(code);
  db.prepare("insert into items(code,level,customer,scope,type,title,summary,facets,status,path,hash,updated_at,weight) values (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(code, p.level, p.customer, p.scope, p.type, "t", "s", "{}", "digerito", "p", "h", "2026-12-10", weight);
};

test("codici: 0001–9999 a 4 cifre come prima, 10000–99999 a 5 cifre; mai zeri iniziali a 5 cifre né 6 cifre", () => {
  assert.deepEqual(parseCode("C.AVVA.ADM.SEL.10000"), { level: "C", customer: "AVVA", scope: "ADM", type: "SEL", seq: 10000, version: 1 });
  assert.deepEqual(parseCode("C.AVVA.ADM.SEL.10000.v3"), { level: "C", customer: "AVVA", scope: "ADM", type: "SEL", seq: 10000, version: 3 });
  for (const c of ["C.AVVA.ADM.SEL.10000", "C.AVVA.ADM.SEL.99999", "C.AVVA.ADM.SEL.0001", "C.AVVA.ADM.SEL.9999", "C.AVVA.ADM.SEL.9999.v2", "S.STD.SRC.FLW.0003"]) assert.equal(isValidCode(c), true, c);
  for (const c of ["C.AVVA.ADM.SEL.01234", "C.AVVA.ADM.SEL.00001", "C.AVVA.ADM.SEL.100000", "C.AVVA.ADM.SEL.123"]) assert.equal(isValidCode(c), false, c);
  assert.equal(formatCode({ level: "C", customer: "AVVA", scope: "ADM", type: "SEL", seq: 7 }), "C.AVVA.ADM.SEL.0007");
  assert.equal(formatCode({ level: "C", customer: "AVVA", scope: "ADM", type: "SEL", seq: 9999 }), "C.AVVA.ADM.SEL.9999");
  assert.equal(formatCode({ level: "C", customer: "AVVA", scope: "ADM", type: "SEL", seq: 10000 }), "C.AVVA.ADM.SEL.10000");
  assert.equal(new RegExp(`^${SEQ_RE_SOURCE}$`).test("10000"), true);
  // ordinamento numerico: 9999 prima di 10000 (lessicograficamente sarebbe il contrario), poi la versione
  const sorted = ["C.AVVA.ADM.SEL.10000", "C.AVVA.ADM.SEL.0002", "C.AVVA.ADM.SEL.9999.v2", "C.AVVA.ADM.SEL.9999", "C.AVVA.ADM.FLD.0001", "C.AVVA.ADM.SEL.10001"].sort(compareCodes);
  assert.deepEqual(sorted, ["C.AVVA.ADM.FLD.0001", "C.AVVA.ADM.SEL.0002", "C.AVVA.ADM.SEL.9999", "C.AVVA.ADM.SEL.9999.v2", "C.AVVA.ADM.SEL.10000", "C.AVVA.ADM.SEL.10001"]);
  // estrazione dal testo: il codice intero, non un prefisso di 4 cifre
  assert.deepEqual("vedi C.AVVA.ADM.SEL.10000 e C.AVVA.ADM.SEL.0042.".match(ITEM_CODE_RE), ["C.AVVA.ADM.SEL.10000", "C.AVVA.ADM.SEL.0042"]);
  assert.equal(CODE_RE.exec("C.AVVA.ADM.SEL.10000")?.[5], "10000");
});

test("assignSeq: dopo 9999 viene 10000 e dopo 10000 viene 10001 (massimo numerico, anche con le versioni)", () => {
  const db = openDb(join(tmp("seq5-"), "k.db"));
  const key = { level: "C", customer: "AVVA", scope: "ADM", type: "SEL" };
  ins(db, "C.AVVA.ADM.SEL.0002");
  ins(db, "C.AVVA.ADM.SEL.9999");
  assert.equal(assignSeq(db, key), 10000);
  ins(db, formatCode({ ...key, seq: 10000 }));
  assert.equal(assignSeq(db, key), 10001, "non i primi 4 caratteri (1000) del SEQ");
  ins(db, "C.AVVA.ADM.SEL.10001.v2");
  assert.equal(assignSeq(db, key), 10002);
  assert.equal(assignSeq(db, { ...key, type: "FLD" }), 1);
  db.close();
});

test("kb next-code: oltre 9999, anche dai file di kb/ e dalle bozze a 5 cifre", () => {
  const root = tmp("seq5-next-");
  const db = openDb(join(root, "k.db"));
  ins(db, "C.AVVA.ADM.SEL.9998");
  const key = { level: "C", customer: "AVVA", scope: "ADM", type: "SEL" };
  assert.deepEqual(nextCodes(db, key, { count: 3 }), ["C.AVVA.ADM.SEL.9999", "C.AVVA.ADM.SEL.10000", "C.AVVA.ADM.SEL.10001"]);
  const kbDir = join(root, "kb");
  const inbox = join(root, "_inbox");
  mkdirSync(kbDir, { recursive: true });
  mkdirSync(join(inbox, "ADM", "digested"), { recursive: true });
  writeFileSync(join(kbDir, "C.AVVA.ADM.SEL.10004.yaml"), "id: x\n");
  writeFileSync(join(inbox, "ADM", "digested", "C.AVVA.ADM.SEL.10007.v2.yaml"), "id: y\n");
  assert.deepEqual(nextCodes(db, key, { kbDir, inbox, count: 1 }), ["C.AVVA.ADM.SEL.10008"]);
  db.close();
});

function wsAt(seqSel) {
  const w = tmp("seq5-ws-");
  mkdirSync(join(w, "customers", "ACME"), { recursive: true });
  const db = openDb(join(w, "customers", "ACME", "knowledge.db"));
  ins(db, `C.ACME.ADM.SEL.${String(seqSel).padStart(4, "0")}`);
  db.close();
  return w;
}

test("atlas-write: con i SEL a 9998 scrive 9999, 10000 e 10001; schema, validate-codes, Atlas, resolveSel e guard li accettano", async () => {
  const w = wsAt(9998);
  const r = writeDraft({ ws: w, customer: "ACME", scope: "ADM", tolerant: true, draft: { page: { signature: "/adm#utenti", title: "Utenti" }, items: [
    { type: "SEL", label: "Cerca", role: "button" }, { type: "SEL", label: "Nuovo", role: "button" }, { type: "SEL", label: "Esporta", role: "link" },
  ] } });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.written.map((x) => x.code), ["C.ACME.ADM.SEL.9999", "C.ACME.ADM.SEL.10000", "C.ACME.ADM.SEL.10001"]);
  const dir = join(w, "customers/ACME/kb/scopes/ADM/selectors");
  const f = join(dir, "C.ACME.ADM.SEL.10000.yaml");
  assert.ok(existsSync(f));
  const obj = YAML.parse(readFileSync(f, "utf8"));
  assert.deepEqual(validateItem(obj), { ok: true, errors: [] });
  assert.equal(validateItem({ ...obj, id: "C.ACME.ADM.SEL.01000" }).ok, false, "zeri iniziali a 5 cifre: non canonico");
  assert.deepEqual(validateCodes([dir]).errors, []);
  assert.equal(SEL_RE.test("C.ACME.ADM.SEL.10000"), true);
  assert.equal(selFile(w, "C.ACME.ADM.SEL.10000", "ACME"), f);
  assert.equal(resolveSel(w, "C.ACME.ADM.SEL.10000", "ACME")?.label, "Nuovo");
  assert.ok(atlasIndex(w, "ACME", "ADM").some((e) => e.code === "C.ACME.ADM.SEL.10001" && e.label === "Esporta"));
  // guard (hooks/lib/guards/plan-step.mjs): il SEL del passo si risolve anche a 5 cifre
  assert.deepEqual(await readSel({ ws: w, customer: "ACME" }, "C.ACME.ADM.SEL.10000"), { code: "C.ACME.ADM.SEL.10000", role: "button", effect: "read" });
  // una seconda scrittura delle stesse etichette: doppioni, nessun codice nuovo
  const again = writeDraft({ ws: w, customer: "ACME", scope: "ADM", tolerant: true, draft: { page: { signature: "/adm#utenti", title: "Utenti" }, items: [{ type: "SEL", label: "Nuovo", role: "button" }] } });
  assert.deepEqual(again.skipped.map((s) => s.existing), ["C.ACME.ADM.SEL.10000"]);
});

test("FLD e OBS a 5 cifre: sensibilità del campo, snapshot di observe-append e session.json validi", () => {
  const w = tmp("seq5-fld-");
  const d = join(w, "customers/ACME/kb/scopes/ADM/fields");
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "C.ACME.ADM.FLD.10000.yaml"), "id: C.ACME.ADM.FLD.10000\nsensitivity:\n  pii: true\n");
  assert.equal(fieldSensitivity(w, "C.ACME.ADM.FLD.10000", "ACME")?.sensitive, true);
  const step = { config: { object: "C.ACME.ADM.CFG.10000" } };
  assert.equal(snapshotCovers({ source: "observe-append", obs: "L.ACME.ADM.OBS.10000", objects: ["C.ACME.ADM.CFG.10000"] }, step), true);
  assert.equal(snapshotCovers({ source: "observe-append", obs: "L.ACME.ADM.OBS.01000", objects: ["C.ACME.ADM.CFG.10000"] }, step), false);
  // il pattern del codice OBS nello schema di session.json (validatore generato degli hook)
  const schema = JSON.parse(readFileSync(new URL("../../schemas/session.schema.json", import.meta.url), "utf8"));
  const pats = JSON.stringify(schema).match(/"pattern":"\^L[^"]*OBS[^"]*"/g) ?? [];
  assert.ok(pats.length >= 1);
  for (const p of pats) {
    const re = new RegExp(JSON.parse(`{${p}}`).pattern, "u");
    assert.equal(re.test("L.ACME.ADM.OBS.10000"), true, p);
    assert.equal(re.test("L.ACME.ADM.OBS.0042"), true, p);
  }
  assert.equal(typeof validateSession, "function");
});

test("kb find: a parità di peso i codici in ordine numerico (9999 prima di 10000)", () => {
  const db = openDb(join(tmp("seq5-find-"), "k.db"));
  for (const c of ["C.AVVA.ADM.SEL.10000", "C.AVVA.ADM.SEL.9999", "C.AVVA.ADM.SEL.0003", "C.AVVA.ADM.SEL.10001"]) ins(db, c);
  assert.deepEqual(find(db, { scope: "ADM", type: "SEL", top: 10 }).map((r) => r.code), ["C.AVVA.ADM.SEL.0003", "C.AVVA.ADM.SEL.9999", "C.AVVA.ADM.SEL.10000", "C.AVVA.ADM.SEL.10001"]);
  db.close();
});
