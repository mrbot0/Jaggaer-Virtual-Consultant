// Punto aperto 6 (pa-2, 11/12/2026): `build-report --kind test --run <RUN>` non leggeva gli esiti del run. step-check scrive
// a piano completato o fermato runs/<RUN>/results/<plan_id>.yaml (status green | yellow | stopped, WP09b: un run di
// select-suite esegue più casi), ma il report di test contava un solo caso, dalla classificazione della sessione
// (pass 1 / fail 0 anche con piani fermati nel run). Ora results, failures e verdetto vengono dagli esiti del run: green ⇒
// pass, stopped ⇒ fail (da classificare con /nrt triage), yellow ⇒ inconcludente, esito illeggibile ⇒ inconcludente e
// riportato; il piano della sessione segue la classificazione della sessione (§29.9). Run sintetico.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { envWs, patchSession, writePlan } from "../helpers/env-fixture.mjs";
import { demoPlan, PLAN } from "../helpers/k6-fixture.mjs";
import { buildReport } from "../../scripts/report/build-report.mjs";
import { validateWith } from "../../scripts/lib/schemas.mjs";

const RUN = "RUN.ACME.20260923.1000.P2P";
const NOW = new Date("2026-09-23T11:00:00Z");

function ws0() {
  const ws = envWs({ env: "sandbox", scope: "P2P" });
  patchSession(ws, (s) => { s.session_code = "SES.ACME.20260923.001"; s.mode = "nrt"; });
  const wf = join(ws, "customers/ACME/.sessions/sess-1/workflow.jsonl");
  const ev = [
    { kind: "task_start", payload: { task: "suite P2P", steps: [{ n: 1, agent: "p2p-expert", class: "ACT-OBS", desc: "apertura" }, { n: 2, agent: "p2p-expert", class: "ACT-CREATE", desc: "salvataggio" }] } },
    { kind: "step_end", payload: { n: 1, status: "ok", note: "pagina aperta", evidence: ["EV-01"] } },
    { kind: "step_end", payload: { n: 2, status: "ok", note: "bozza salvata", evidence: ["EV-02"] } },
  ].map((e, i) => JSON.stringify({ seq: i + 1, ts: `2026-09-23T10:4${i}:00.000Z`, ...e }));
  writeFileSync(wf, `${ev.join("\n")}\n`);
  return ws;
}
// esito di un piano come lo scrive step-check (scripts/decide/step-check.mjs)
function result(ws, run, planId, status, { raw = null } = {}) {
  const dir = join(ws, "customers/ACME/runs", run, "results");
  mkdirSync(dir, { recursive: true });
  const doc = raw ?? YAML.stringify({ plan_id: planId, plan_hash: `h-${planId}`, fingerprint: `f-${planId}`, plan_file: `runs/${run}/plan.json`, run, status, steps: 2, completed_at: "2026-09-23T10:50:00.000Z" });
  writeFileSync(join(dir, `${planId}.yaml`), doc);
  writeFileSync(join(ws, "customers/ACME/runs", run, "result.yaml"), doc);
}

test("run con piani verdi, fermati, gialli e un esito illeggibile: conteggi, fallimenti e verdetto dagli esiti del run", async () => {
  const ws = ws0();
  result(ws, RUN, "PLAN.NRT-P2P-0001", "green");
  result(ws, RUN, "PLAN.NRT-P2P-0002", "stopped");
  result(ws, RUN, "PLAN.NRT-P2P-0003", "yellow");
  result(ws, RUN, "PLAN.NRT-P2P-0004", null, { raw: "plan_id: [non chiuso\n" });
  result(ws, "RUN.ACME.20260922.0900.P2P", "PLAN.NRT-P2P-0009", "stopped");   // altro run: non conta
  const r = await buildReport({ ws, sid: "sess-1", kind: "test", title: "Suite P2P", run: RUN, release: "R25.3", now: NOW });
  const y = YAML.parse(readFileSync(join(ws, `customers/ACME/reports/${r.code}.yaml`), "utf8"));
  assert.ok(validateWith("rpt.schema.json", y).ok);
  assert.equal(y.run, RUN);
  assert.deepEqual(y.results, { pass: 1, fail: 1, flaky: 0, inconclusive: 2, expected_errors_received: 0, expected_errors_declared: 0 });
  assert.deepEqual(y.failures.map((f) => [f.case, f.status]), [["PLAN.NRT-P2P-0002", "stopped"], ["PLAN.NRT-P2P-0003", "yellow"], ["PLAN.NRT-P2P-0004", "illeggibile"]]);
  assert.match(y.failures[0].class, /triage/);
  assert.equal(y.verdict.value, "NO-GO");
  assert.deepEqual(y.plan_results.map((p) => p.plan_id), ["PLAN.NRT-P2P-0001", "PLAN.NRT-P2P-0002", "PLAN.NRT-P2P-0003", "PLAN.NRT-P2P-0004"]);
  const md = readFileSync(join(ws, `customers/ACME/reports/${r.code}.md`), "utf8");
  assert.match(md, /pass 1 · fail 1 · flaky 0 · inconcludenti 2/);
  assert.match(md, /PLAN\.NRT-P2P-0002/);
});

test("run tutto verde: GO con un pass per piano; senza esiti nel run il report resta quello della sessione", async () => {
  const ws = ws0();
  result(ws, RUN, "PLAN.NRT-P2P-0001", "green");
  result(ws, RUN, "PLAN.NRT-P2P-0002", "green");
  const r = await buildReport({ ws, sid: "sess-1", kind: "test", title: "Suite P2P", run: RUN, now: NOW });
  assert.deepEqual([r.report.results.pass, r.report.results.fail, r.report.results.inconclusive], [2, 0, 0]);
  assert.deepEqual(r.report.failures, []);
  assert.equal(r.report.verdict.value, "GO");
  const none = await buildReport({ ws, sid: "sess-1", kind: "test", title: "Senza run", run: "RUN.ACME.20260923.1200.P2P", now: NOW });
  assert.deepEqual([none.report.results.pass, none.report.results.fail], [1, 0], "nessun esito nel run: la classificazione della sessione, come prima");
  assert.equal(none.report.plan_results, undefined);
});

test("il piano della sessione segue la classificazione della sessione: verde nel run ma errore bloccante ⇒ fail", async () => {
  const ws = ws0();
  const file = writePlan(ws, demoPlan(), RUN);
  result(ws, RUN, PLAN, "green");
  result(ws, RUN, "PLAN.NRT-P2P-0001", "green");
  const r = await buildReport({ ws, sid: "sess-1", kind: "test", planFile: file, title: "NRT con stato errato", run: RUN,
    expected: { state: "PENDING_APPROVAL" }, observed: { state: "DRAFT" }, now: NOW });
  assert.equal(r.outcome, "ERROR-BLOCKING");
  assert.deepEqual([r.report.results.pass, r.report.results.fail], [1, 1]);
  assert.deepEqual(r.report.failures.map((f) => [f.case, f.class]), [[PLAN, "ERROR-BLOCKING"]]);
  assert.equal(r.report.verdict.value, "NO-GO");
});
