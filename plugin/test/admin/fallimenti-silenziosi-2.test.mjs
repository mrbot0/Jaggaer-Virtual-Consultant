// 10/12/2026 (perf-2, punto 4 — fallimenti silenziosi lasciati aperti dal ciclo precedente). Regola dell'utente: «quando va
// in errore non si deve bloccare subito ma deve fare quello che può e tracciare l'errore». Ogni caso qui sotto era un
// errore inghiottito (catch vuoto, null, elenco vuoto) che portava a un esito sbagliato. Ora si prosegue con il resto,
// l'errore è nel risultato (e su stderr dalle CLI, exit 2 con ok:false, partial:true); i controlli di sicurezza
// (isolamento del cliente, firma dei checkpoint) restano fail-closed. Cartelle temporanee, mai dati reali.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { openDb } from "../../scripts/kb/db.mjs";
import { mkWs, seedSession } from "../helpers/hook-env.mjs";
import { envWs, writePlan } from "../helpers/env-fixture.mjs";
import { demoAtlas, demoPlan, snap } from "../helpers/k6-fixture.mjs";
import { ws09d, cli } from "../helpers/wp09d.mjs";

const tmp = (p) => realpathSync.native(mkdtempSync(join(tmpdir(), p)));
const put = (f, text) => { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, text); return f; };
async function captured(fn) {
  const out = []; const err = [];
  const log = console.log; const error = console.error;
  console.log = (s) => out.push(String(s)); console.error = (s) => err.push(String(s));
  try { return { code: await fn(), out, err }; } finally { console.log = log; console.error = error; }
}
const lastJson = (c) => JSON.parse(c.out.at(-1));

// ——— A. step-check: chiave dei checkpoint e verde con checkpoint illeggibili ———
test("step-check checkpointKey: una chiave esistente ma illeggibile non si sovrascrive (prima: rigenerata, tutti i checkpoint firmati diventavano invalidi in silenzio)", async () => {
  const { checkpointKey } = await import("../../scripts/decide/step-check.mjs");
  const ws = tmp("jvc-fs2-key-");
  const f = put(join(ws, ".jvc/checkpoint.key"), "non-una-chiave\n");
  assert.throws(() => checkpointKey(ws), /checkpoint\.key/);
  assert.equal(readFileSync(f, "utf8"), "non-una-chiave\n", "file intatto");
  // assente ⇒ si crea come prima
  const ws2 = tmp("jvc-fs2-key2-");
  assert.match(checkpointKey(ws2), /^[0-9a-f]{64}$/);
});

test("step-check: piano completato con un checkpoint illeggibile ⇒ non verde (prima: il checkpoint spariva e il run era green)", async () => {
  const { check } = await import("../../scripts/decide/step-check.mjs");
  const ws = envWs({ env: "sandbox", scope: "P2P" });
  demoAtlas(ws);
  const plan = { ...demoPlan(), steps: demoPlan().steps.slice(0, 2) };
  const RUN = "RUN.ACME.20261210.1000.ADM";
  const file = writePlan(ws, plan, RUN);
  await check({ ws, sid: "sess-1", planFile: file, step: 1, snapshot: null });
  const page1 = snap("chrome-devtools", "ok").replace("/edit/10045", "/new").replace("Richiesta d'acquisto\" level", "Nuova richiesta\" level");
  const r1 = await check({ ws, sid: "sess-1", planFile: file, step: 1, snapshot: page1 });
  assert.equal(r1.status, "ok", JSON.stringify(r1.divergences));
  writeFileSync(join(ws, "customers/ACME/runs", RUN, "checkpoints/1.json"), "{ \"plan_id\": ");
  const r2 = await check({ ws, sid: "sess-1", planFile: file, step: 2, snapshot: snap("playwright", "ok") });
  assert.equal(r2.plan_status, "completed", JSON.stringify(r2));
  const y = YAML.parse(readFileSync(join(ws, "customers/ACME/runs", RUN, "result.yaml"), "utf8"));
  assert.notEqual(y.status, "green");
  assert.match(JSON.stringify(y.checkpoint_errors), /1\.json/);
});

// ——— B. learn validate / outcomes --expire / calibrate ———
test("learn validate: una lezione illeggibile non ferma il lotto (prima: eccezione alla prima, nessuna validata); la CLI dice parziale", async () => {
  const { validateLessons, run } = await import("../../scripts/kb/lesson.mjs");
  const ws = tmp("jvc-fs2-lsn-");
  const root = join(ws, "customers", "AVVA");
  mkdirSync(join(root, "lessons", "L.AVVA.ANL.LSN.0001.md"), { recursive: true });   // una cartella col nome di una lezione: illeggibile
  put(join(root, "lessons", "L.AVVA.ANL.LSN.0002.md"), "---\nid: L.AVVA.ANL.LSN.0002\nstatus: proposed\nscope: ANL\n---\n# Lezione\n\n1. Contesto: prova.\n");
  const db = openDb(join(root, "knowledge.db"));
  try {
    const r = validateLessons(db, root, {});
    const by = Object.fromEntries(r.map((x) => [x.code, x]));
    assert.equal(by["L.AVVA.ANL.LSN.0002"]?.status, "rejected", JSON.stringify(r));
    assert.equal(by["L.AVVA.ANL.LSN.0001"]?.status, "error", JSON.stringify(r));
    assert.ok(by["L.AVVA.ANL.LSN.0001"].error);
  } finally { db.close(); }
  const c = await captured(() => run(["--root", root, "--db", join(root, "knowledge.db"), "--json"]));
  assert.equal(c.code, 2, c.out.join("\n"));
  const j = lastJson(c);
  assert.equal(j.ok, false); assert.equal(j.partial, true);
  assert.ok(c.err.some((l) => /L\.AVVA\.ANL\.LSN\.0001/.test(l)), c.err.join("\n"));
});

test("learn outcomes --expire: un esito che non si registra non ferma gli altri (prima: eccezione al primo)", async () => {
  const { expire, declareExpected } = await import("../../scripts/digest/outcomes.mjs");
  const root = tmp("jvc-fs2-out-");
  const db = openDb(join(root, "knowledge.db"));
  try {
    db.prepare("insert into decisions(code,table_code,agent,session,subject_code,inputs,outcome,at) values (?,?,?,?,?,?,?,?)").run("L.ACME.ADM.DEC.0518", "DT-007", "adm-expert", "SES.ACME.20260922.003", "C.ACME.ADM.CFG.0019", "{}", "R2", "2026-09-22T11:00:00Z");
    declareExpected(db, { dec: "L.ACME.ADM.DEC.0001", expect: "DEC sparita dal registro", release: "R25.1" });
    declareExpected(db, { dec: "L.ACME.ADM.DEC.0518", expect: "CFG verde", release: "R25.2" });
    const errors = [];
    const r = expire(db, ["R25.1", "R25.2", "R25.3", "R25.4"], { root, errors });
    assert.deepEqual(r.map((x) => x.dec), ["L.ACME.ADM.DEC.0518"]);
    assert.equal(errors.length, 1, JSON.stringify(errors));
    assert.equal(errors[0].dec, "L.ACME.ADM.DEC.0001");
  } finally { db.close(); }
});

test("learn calibrate: una tabella che non si carica non ferma le altre (prima: eccezione per tutte) e le DEC escluse sono contate", async () => {
  const { evaluate, loadTable, writeDecision } = await import("../../scripts/decide/dt-eval.mjs");
  const { calibrate } = await import("../../scripts/digest/calibrate.mjs");
  const root = tmp("jvc-fs2-cal-");
  const db = openDb(join(root, "knowledge.db"));
  try {
    const t = loadTable("DT-002");
    const SM = { risk: "R2", shape: "libresco", mandatory_missing: false, open_contradiction: false, novelty: true };
    const OK = { risk: "R1", shape: "libresco", mandatory_missing: false, open_contradiction: false, novelty: true };
    const add = (inputs, priors, result) => { const code = writeDecision(db, { customer: "ACME", scope: "ADM", root, result: evaluate(t, inputs, { priors }), agent: "adm-expert", at: "2026-08-10T00:00:00Z", context: { effects: true } }); db.prepare("insert into outcomes(decision_code,result) values (?,?)").run(code, result); return code; };
    for (let i = 0; i < 4; i++) add(SM, { disproved_procedi: 0.3 }, "smentita");
    for (let i = 0; i < 8; i++) add(OK, {}, "confermata");
    const odd = add(OK, {}, "confermata");
    db.prepare("update decisions set inputs=? where code=?").run(JSON.stringify({ risk: "R9" }), odd);
    db.prepare("insert into decisions(code,table_code,agent,session,subject_code,inputs,outcome,at) values (?,?,?,?,?,?,?,?)").run("L.ACME.ADM.DEC.0999", "DT-099", "adm-expert", "S", "C.ACME.ADM.CFG.0001", "{}", "x", "2026-08-10T00:00:00Z");
    db.prepare("insert into outcomes(decision_code,result) values (?,?)").run("L.ACME.ADM.DEC.0999", "confermata");
    const r = calibrate(db, { outDir: join(root, "proposals") });
    assert.equal(r.errors.length, 1, JSON.stringify(r));
    assert.equal(r.errors[0].table, "DT-099");
    const dt2 = [...r.proposals, ...r.skipped].find((x) => x.table === "DT-002");
    assert.ok(dt2, JSON.stringify(r));
    assert.deepEqual(dt2.excluded?.map((x) => x.code), [odd], JSON.stringify(dt2));
  } finally { db.close(); }
});

// ——— C. learn patterns: un PAT e un PBK per firma, errori per gruppo ———
const TK = (i, summary, extra = {}) => ({ id: `TKT-${String(i).padStart(10, "0")}`, summary, scope: "P2P", module: "rda", ...extra });
function ticketsFile(ws, tickets) { return put(join(ws, "customers/ACME/analysis/_import/2026-12-10.json"), JSON.stringify({ tickets })); }

test("learn patterns --write rieseguito a dati invariati: stessi codici, nessun PAT/PBK nuovo; un pattern nuovo prende il SEQ successivo (prima: PAT.0003 e .0004 doppioni)", () => {
  const ws = ws09d("jvc-fs2-pat-");
  ticketsFile(ws, [TK(1, "Errore al salvataggio della RdA 123", { root_cause: "Lookup CdC" }), TK(2, "Errore al salvataggio della RdA 456", { root_cause: "Lookup CdC" })]);
  const a = cli("scripts/digest/learn.mjs", ["patterns", "--customer", "ACME", "--write", "--json"], { ws });
  assert.equal(a.status, 0, a.stdout + a.stderr);
  assert.deepEqual(a.json.written.map((w) => [w.pattern, w.playbook, w.status]), [["C.ACME.P2P.PAT.0001", "C.ACME.P2P.PBK.0001", "creato"]]);
  const b = cli("scripts/digest/learn.mjs", ["patterns", "--customer", "ACME", "--write", "--json"], { ws });
  assert.equal(b.status, 0, b.stdout + b.stderr);
  assert.deepEqual(b.json.written.map((w) => [w.pattern, w.playbook, w.status]), [["C.ACME.P2P.PAT.0001", "C.ACME.P2P.PBK.0001", "invariato"]]);
  assert.deepEqual(readdirSync(join(ws, "customers/ACME/analysis/patterns")).sort(), ["C.ACME.P2P.PAT.0001.yaml"]);
  // un ticket in più nello stesso gruppo ⇒ stesso codice, revisione 2; un gruppo nuovo ⇒ PAT.0002
  ticketsFile(ws, [TK(1, "Errore al salvataggio della RdA 123", { root_cause: "Lookup CdC" }), TK(2, "Errore al salvataggio della RdA 456", { root_cause: "Lookup CdC" }), TK(3, "Errore al salvataggio della RdA 789", { root_cause: "Lookup CdC" }),
    TK(4, "Catalogo non pubblicato", { module: "cat" }), TK(5, "Catalogo non pubblicato", { module: "cat" })]);
  const c = cli("scripts/digest/learn.mjs", ["patterns", "--customer", "ACME", "--write", "--json"], { ws });
  assert.equal(c.status, 0, c.stdout + c.stderr);
  const by = Object.fromEntries(c.json.written.map((w) => [w.pattern, w]));
  assert.equal(by["C.ACME.P2P.PAT.0001"].status, "aggiornato");
  assert.equal(by["C.ACME.P2P.PAT.0002"].status, "creato");
  const pat = YAML.parse(readFileSync(join(ws, "customers/ACME/analysis/patterns/C.ACME.P2P.PAT.0001.yaml"), "utf8"));
  assert.equal(pat.occurrences, 3); assert.equal(pat.revision, 2);
});

test("learn patterns --write: un gruppo che non si scrive (confine dei domini) non ferma gli altri; la CLI dice parziale", () => {
  const ws = ws09d("jvc-fs2-pat2-");
  ticketsFile(ws, [TK(1, "Errore A sul salvataggio", { root_cause: "vedi NRT.ACME.P2P.NEG.0036" }), TK(2, "Errore A sul salvataggio", { root_cause: "vedi NRT.ACME.P2P.NEG.0036" }),
    TK(3, "Errore B in approvazione", { module: "wf" }), TK(4, "Errore B in approvazione", { module: "wf" })]);
  const r = cli("scripts/digest/learn.mjs", ["patterns", "--customer", "ACME", "--write", "--json"], { ws });
  assert.notEqual(r.status, 0, r.stdout);
  assert.equal(r.json.ok, false); assert.equal(r.json.partial, true);
  assert.equal(r.json.written.length, 1, r.stdout);
  assert.equal(r.json.errors.length, 1);
  assert.match(r.json.errors[0].error, /confine/);
  assert.match(r.stderr, /confine/);
});

// ——— D. xray build-payload, checks-run, run-results, baseline, evidence, review, doctor ———
function payloadWs() {
  const ws = mkWs("jvc-fs2-pay-");
  seedSession(ws, { scope: "P2P" });
  const RUN = "RUN.ACME.20261118.1000.P2P"; const id = "NRT.ACME.P2P.POS.0012";
  const runDir = join(ws, "customers/ACME/runs", RUN);
  put(join(runDir, "cases", id, "plan.json"), JSON.stringify({ plan_id: `PLAN.${id}`, customer: "ACME", env: "sandbox", goal: "g", steps: [{ n: 1, verb: "NAVIGATE", action_class: "ACT-OBS" }] }));
  put(join(runDir, "results", `PLAN.${id}.yaml`), YAML.stringify({ plan_id: `PLAN.${id}`, status: "green" }));
  put(join(ws, "customers/ACME/tests/cases/P2P", `${id}.yaml`), YAML.stringify({ id, title: "Caso", alm: { test_key: "PROJ-12" } }));
  return { ws, RUN, id, runDir };
}

test("build-payload: gli RPT del DB illeggibili non valgono come «nessun RPT» (prima: verde dai results ⇒ PASSED anche con un RPT ERROR-BLOCKING): errore tracciato, caso TODO", async () => {
  const { buildPayload } = await import("../../scripts/xray/build-payload.mjs");
  const { ws, RUN, id } = payloadWs();
  put(join(ws, "customers/ACME/knowledge.db"), "questo non è un database sqlite, è testo");
  const doc = await buildPayload(ws, { customer: "ACME", run: RUN, config: { attachments_cap: 5 } });
  const c = doc.executions.P2P.cases.find((x) => x.case === id);
  assert.equal(c.status, "TODO", JSON.stringify(c));
  assert.ok(doc.errors?.some((e) => /RPT|reports|knowledge\.db/.test(e)), JSON.stringify(doc.errors));
});

test("checks-run no-new-errors: un'osservazione recente illeggibile non vale come «0 errori» (prima: saltata, pass)", async () => {
  const { SCRIPT_CHECKS } = await import("../../scripts/run/checks-run.mjs");
  const ws = tmp("jvc-fs2-nne-");
  put(join(ws, "customers/ACME/observations/OBS-0001.yaml"), "id: L.ACME.P2P.OBS.0001\nerrors: [rotto\n");
  const r = SCRIPT_CHECKS["no-new-errors"]({ ws, customer: "ACME", session: {}, now: new Date() });
  assert.equal(r.status, "fail", JSON.stringify(r));
  assert.match(r.detail, /illeggibil/);
});

test("checks-run: i casi del manifest illeggibili sono tracciati e fixtures-present fallisce (prima: casi spariti, fixture «trovate»)", async () => {
  const { manifestCases, SCRIPT_CHECKS } = await import("../../scripts/run/checks-run.mjs");
  const ws = tmp("jvc-fs2-man-");
  const RUN = "RUN.ACME.20261118.1000.XSC";
  put(join(ws, "customers/ACME/runs", RUN, "manifest.yaml"), YAML.stringify({ cases: [{ file: "tests/cases/XSC/NRT.ACME.XSC.POS.0001.yaml" }] }));
  put(join(ws, "customers/ACME/tests/cases/XSC/NRT.ACME.XSC.POS.0001.yaml"), "id: [rotto\n");
  const m = manifestCases(ws, "ACME", RUN);
  assert.equal(m.cases.length, 0);
  assert.equal(m.errors.length, 1, JSON.stringify(m));
  const r = SCRIPT_CHECKS["fixtures-present"]({ ws, customer: "ACME", session: {}, cases: m.cases, case_errors: m.errors, now: new Date() });
  assert.equal(r.status, "fail", JSON.stringify(r));
  assert.match(r.detail, /illeggibil/);
});

test("run-results: un esito illeggibile è tracciato e blocca la promozione (prima: scartato, e gli ultimi 3 verdi promuovevano il caso)", async () => {
  const { runResults } = await import("../../scripts/lib/run-results.mjs");
  const { decide } = await import("../../scripts/run/promotion.mjs");
  const ws = tmp("jvc-fs2-rr-");
  const P = "PLAN.NRT.ACME.CAT.POS.0001";
  const res = (run, status, at) => put(join(ws, "customers/ACME/runs", run, "results", `${P}.yaml`), YAML.stringify({ plan_id: P, status, completed_at: at }));
  res("RUN.ACME.20261201.1000.CAT", "green", "2026-12-01T10:00:00Z");
  res("RUN.ACME.20261202.1000.CAT", "green", "2026-12-02T10:00:00Z");
  res("RUN.ACME.20261203.1000.CAT", "green", "2026-12-03T10:00:00Z");
  put(join(ws, "customers/ACME/runs/RUN.ACME.20261204.1000.CAT/results", `${P}.yaml`), "plan_id: [rotto\n");
  const errors = [];
  const results = runResults(ws, "ACME", { planIds: [P], errors });
  assert.equal(results.length, 3);
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.equal(errors[0].plan_id, P);
  const d = decide({ id: "NRT.ACME.CAT.POS.0001", state: "shadow" }, { results, resultErrors: errors });
  assert.equal(d.to, "shadow", d.reason);
  assert.match(d.reason, /illeggibil/);
});

test("config baseline: DB delle osservazioni illeggibile ⇒ errore tracciato e baseline marcata parziale (prima: baseline «completa» senza le OBS); latestBaseline riporta le baseline illeggibili", async () => {
  const { captureObjects, latestBaseline, run } = await import("../../scripts/config/baseline.mjs");
  const ws = tmp("jvc-fs2-bl-");
  put(join(ws, "customers/ACME/knowledge.db"), "non è un database");
  const cap = captureObjects(ws, "ACME", "sbx");
  assert.ok(cap.errors?.length, JSON.stringify(cap));
  const input = put(join(ws, "in.yaml"), YAML.stringify({ objects: { "workflow.rda": { values: { soglia: 1000 } } } }));
  const c = await captured(() => run(["--customer", "ACME", "--env", "sbx", "--input", input, "--workspace", ws, "--json"], { JVC_WORKSPACE: ws }));
  assert.equal(c.code, 2, c.out.join("\n") + c.err.join("\n"));
  const j = lastJson(c);
  assert.equal(j.ok, false); assert.equal(j.partial, true);
  const doc = YAML.parse(readFileSync(j.file, "utf8"));
  assert.equal(doc.partial, true);
  // una baseline più recente illeggibile non sparisce: latestBaseline la riporta
  put(join(ws, "customers/ACME/config-baselines/sbx/2099-01-01.yaml"), "captured_at: [rotto\n");
  const errors = [];
  latestBaseline(ws, "ACME", "sbx", { errors });
  assert.equal(errors.length, 1, JSON.stringify(errors));
});

test("evidence select: plan.json, checkpoint ed EVD illeggibili sono tracciati in errors (prima: ignorati, evidenze perse in silenzio)", async () => {
  const { selectEvidence } = await import("../../scripts/evidence/select.mjs");
  const ws = mkWs("jvc-fs2-ev-");
  const RUN = "RUN.ACME.20261118.1000.P2P"; const id = "NRT.ACME.P2P.POS.0012";
  const runDir = join(ws, "customers/ACME/runs", RUN);
  put(join(runDir, "cases", id, "plan.json"), "{ \"plan_id\": ");
  put(join(runDir, "checkpoints/1.json"), "{ rotto");
  put(join(runDir, "cases", id, "evidence/01.yaml"), "type: [EVD\n");
  const r = selectEvidence(ws, { customer: "ACME", run: RUN });
  const files = (r.errors ?? []).map((e) => e.file.replace(/\\/g, "/"));
  assert.ok(files.some((f) => f.endsWith("plan.json")), JSON.stringify(r.errors));
  assert.ok(files.some((f) => f.endsWith("checkpoints/1.json")), JSON.stringify(r.errors));
  assert.ok(files.some((f) => f.endsWith("evidence/01.yaml")), JSON.stringify(r.errors));
});

test("review queue: un digerito illeggibile entra nella coda (strato «illeggibili») invece di sparire", async () => {
  const { buildQueue } = await import("../../scripts/kb/review.mjs");
  const root = tmp("jvc-fs2-rev-");
  put(join(root, "_inbox/CAT/digested/C.ACME.CAT.FLW.0001.yaml"), "id: [rotto\n");
  put(join(root, "_inbox/CAT/digested/C.ACME.CAT.FLW.0002.yaml"), YAML.stringify({ id: "C.ACME.CAT.FLW.0002", type: "FLW", facets: { F12: "quarantena" } }));
  const q = buildQueue({ inboxRoot: root });
  const unr = q.strata.find((s) => s.stratum === "illeggibili");
  assert.ok(unr, JSON.stringify(q.strata.map((s) => s.stratum)));
  assert.equal(unr.items.length, 1);
  assert.match(unr.items[0].file.replace(/\\/g, "/"), /digested\/C\.ACME\.CAT\.FLW\.0001\.yaml$/);
  assert.equal(q.strata.find((s) => s.stratum === "quarantena").items.length, 1, "gli altri strati come prima");
});

test("doctor compensazioni: un session.json illeggibile non vale come «nessuna compensazione pendente» (prima: saltato, verde)", async () => {
  const { checkCompensations } = await import("../../scripts/admin/doctor.mjs");
  const ws = tmp("jvc-fs2-doc-");
  put(join(ws, "customers/ACME/.sessions/sess-old/session.json"), "{ \"pending\": { \"compensations\": [");
  const r = checkCompensations(ws, ["ACME"], { sid: null, customer: null });
  assert.notEqual(r.status, "green", JSON.stringify(r));
  assert.match(r.detail, /illeggibil/);
  assert.match(r.detail, /sess-old/);
});

// ——— E. isolamento del cliente: una sessione illeggibile non salta il controllo (fail-closed) ———
function corruptSessionWs() {
  const ws = mkWs("jvc-fs2-iso-");
  seedSession(ws, { scope: "CAT" });
  writeFileSync(join(ws, "customers/ACME/.sessions/sess-1/session.json"), "{ \"customer\": \"ACME\", rotto");
  return ws;
}
const ISO = /illeggibile.*isolamento|isolamento.*illeggibile/i;

test("isolamento: kb deprecate con la sessione illeggibile ⇒ rifiuto (exit 3), mai un altro cliente in silenzio", async () => {
  const { main } = await import("../../scripts/kb/lifecycle.mjs");
  const ws = corruptSessionWs();
  const c = await captured(() => main("deprecate", ["C.BETA.CAT.FLW.0001", "--superseded-by", "C.BETA.CAT.FLW.0002", "--customer", "BETA", "--workspace", ws, "--json"], { JVC_WORKSPACE: ws }));
  assert.equal(c.code, 3, c.out.join("\n"));
  assert.match(lastJson(c).error, ISO);
});

test("isolamento: atlas-write con la sessione illeggibile ⇒ rifiuto (exit 3)", async () => {
  const { main } = await import("../../scripts/kb/atlas-write.mjs");
  const ws = corruptSessionWs();
  const draft = put(join(ws, "bozza.yaml"), YAML.stringify({ page: "x", items: [] }));
  const c = await captured(() => main(["--in", draft, "--customer", "BETA", "--scope", "CAT", "--workspace", ws, "--json"], { JVC_WORKSPACE: ws, CLAUDE_PROJECT_DIR: ws }));
  assert.equal(c.code, 3, c.out.join("\n"));
  assert.match(lastJson(c).error, ISO);
});

test("isolamento: atlas-build con la sessione illeggibile ⇒ rifiuto (exit 3)", async () => {
  const { main } = await import("../../scripts/kb/atlas-build.mjs");
  const ws = corruptSessionWs();
  const c = await captured(() => main(["--session", "sess-1", "--customer", "BETA", "--workspace", ws, "--json"], { JVC_WORKSPACE: ws }));
  assert.equal(c.code, 3, c.out.join("\n"));
  assert.match(lastJson(c).error, ISO);
});

test("isolamento: compose-plan e template-fill con la sessione illeggibile ⇒ rifiuto (exit 3) — stesso schema di template-learn", async () => {
  const ws = corruptSessionWs();
  const cp = await import("../../scripts/decide/compose-plan.mjs");
  const c1 = await captured(() => cp.main(["--goal", "x", "--scope", "CAT", "--env", "sbx", "--out", "runs/RUN.BETA.20261210.0001.CAT/plan.json", "--customer", "BETA", "--workspace", ws, "--json"], { JVC_WORKSPACE: ws, CLAUDE_PROJECT_DIR: ws }));
  assert.equal(c1.code, 3, c1.out.join("\n"));
  assert.match(lastJson(c1).error, ISO);
  const tf = await import("../../scripts/decide/template-fill.mjs");
  const data = put(join(ws, "righe.yaml"), YAML.stringify([{ codice: "1" }]));
  const c2 = await captured(() => tf.main(["--tpl", "C.BETA.VEN.TPL.0001", "--data", data, "--out", "runs/RUN.BETA.20261210.0001.VEN/import/x.csv", "--scope", "VEN", "--customer", "BETA", "--workspace", ws, "--json"], { JVC_WORKSPACE: ws, CLAUDE_PROJECT_DIR: ws }));
  assert.equal(c2.code, 3, c2.out.join("\n"));
  assert.match(lastJson(c2).error, ISO);
});

test("isolamento: template-learn con la sessione illeggibile ⇒ rifiuto (exit 3)", async () => {
  const { main } = await import("../../scripts/kb/template-learn.mjs");
  const ws = corruptSessionWs();
  const file = put(join(ws, "modello.csv"), "codice;nome\n");
  const c = await captured(() => main(["--file", file, "--object", "fornitore", "--scope", "VEN", "--page", "ven/import", "--customer", "BETA", "--workspace", ws, "--json"], { JVC_WORKSPACE: ws, CLAUDE_PROJECT_DIR: ws }));
  assert.equal(c.code, 3, c.out.join("\n"));
  assert.match(lastJson(c).error, ISO);
});
