// 10/12/2026 (ciclo 3 di bug fixing, NRT e ALM): con Jira irraggiungibile `publish` mette la pubblicazione in coda ed esce
// con 0 (ADR-22: la run non fallisce), ma `verify` usciva con 1 («in coda offline … poi verify») — un errore per uno stato
// legittimo, che fermava `release-check`. E con uno scope pubblicato e uno in coda verify verificava il primo e taceva il
// secondo. Ora: verify verifica ciò che è pubblicato, riporta gli scope in coda (`queued`, `complete: false`) ed esce con
// 0 se non ci sono differenze; 1 resta solo per "nulla di pubblicato né in coda".
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import YAML from "yaml";
import { mkWs, seedSession, cleanEnv, pinXray } from "../helpers/hook-env.mjs";
import { startAlmMock, closedUrl, almPlugin, CREDS } from "../helpers/alm-http-mock.mjs";
import { startMcp, initialized } from "../helpers/mcp-client.mjs";
import { OfflineQueue } from "../../mcp/alm-server/queue.mjs";

const RUN = "RUN.ACME.20261210.0900.P2P";
const P2P = "NRT.ACME.P2P.POS.0012"; const CAT = "NRT.ACME.CAT.POS.0001";
const KEYS = { [P2P]: "PROJ-12", [CAT]: "PROJ-41" };
let http; let PLUGIN;
before(async () => { PLUGIN = almPlugin(); http = await startAlmMock({ tests: Object.values(KEYS).map((key) => ({ key, summary: key, labels: [] })) }); });
after(async () => { await http.close(); });

function xrayYaml(ws, base) {
  writeFileSync(join(ws, "customers/ACME/config/xray.yaml"), `deployment: server\nbase_url: ${base}\nproject: PROJ\ntest_plan_by_scope: { P2P: PROJ-50, CAT: PROJ-60 }\nnetwork: { retries: 1, backoff_ms: 0, timeout_ms: 3000 }\n`);
  pinXray(ws);
}
function addCase(ws, id) {
  const scope = id.split(".")[2];
  const dir = join(ws, "customers/ACME/runs", RUN, "cases", id);
  mkdirSync(join(dir, "evidence"), { recursive: true });
  writeFileSync(join(dir, "plan.json"), JSON.stringify({ plan_id: `PLAN.${id}`, customer: "ACME", env: "sandbox", goal: "g", steps: [{ n: 1, verb: "NAVIGATE", action_class: "ACT-OBS", note: "passo 1" }, { n: 2, verb: "FILL", action_class: "ACT-OBS", note: "passo 2" }], evidence: [{ at: 2, kind: "assertion" }] }));
  const buf = Buffer.from(`png-${id}`);
  writeFileSync(join(dir, "evidence", "01.png"), buf);
  writeFileSync(join(dir, "evidence", "01.yaml"), YAML.stringify({ id: "EV-01", type: "EVD", plan: `PLAN.${id}`, step: 2, scope, kind: "assertion", caption: "passo 2",
    file: `customers/ACME/runs/${RUN}/cases/${id}/evidence/01.png`, sha256: createHash("sha256").update(buf).digest("hex"), profile: "strict", publishable: true, ts: "2026-12-10T09:00:00Z" }));
  mkdirSync(join(ws, "customers/ACME/runs", RUN, "results"), { recursive: true });
  writeFileSync(join(ws, "customers/ACME/runs", RUN, "results", `PLAN.${id}.yaml`), YAML.stringify({ plan_id: `PLAN.${id}`, status: "green" }));
  const cd = join(ws, "customers/ACME/tests/cases", scope); mkdirSync(cd, { recursive: true });
  writeFileSync(join(cd, `${id}.yaml`), YAML.stringify({ id, title: `Caso ${id}`, alm: { test_key: KEYS[id] } }));
}
function setup(base) {
  const ws = mkWs();
  seedSession(ws, { scope: "P2P" });
  mkdirSync(join(ws, "customers/ACME/config"), { recursive: true });
  xrayYaml(ws, base);
  addCase(ws, P2P); addCase(ws, CAT);
  return ws;
}
const cli = (name, args, ws) => new Promise((resolve) => {
  const ch = spawn(process.execPath, [join(PLUGIN, "scripts/xray", `${name}.mjs`), ...args, "--workspace", ws, "--json"], { env: cleanEnv({ JVC_WORKSPACE: ws, ...CREDS }) });
  let stdout = ""; let stderr = "";
  ch.stdout.on("data", (d) => { stdout += d; }); ch.stderr.on("data", (d) => { stderr += d; });
  const t = setTimeout(() => ch.kill(), 60000);
  ch.on("close", (status) => { clearTimeout(t); let json = null; try { json = JSON.parse(stdout.trim().split("\n").pop()); } catch { json = null; } resolve({ status, stdout, stderr, json }); });
});

test("verify con la pubblicazione in coda offline: exit 0 (non è un errore), scope riportato in `queued`, complete:false", async () => {
  const ws = setup(await closedUrl());
  const p = await cli("publish", ["--run", RUN, "--scope", "P2P"], ws);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.equal(p.json.executions[0].status, "in coda");
  const v = await cli("verify", ["--run", RUN], ws);
  assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.equal(v.json.ok, true);
  assert.equal(v.json.complete, false);
  assert.deepEqual(v.json.queued.map((q) => q.scope), ["P2P"]);
  assert.deepEqual(v.json.executions, []);
  assert.match(v.json.note, /retry-queued/);
});

test("verify con uno scope pubblicato e uno in coda: verifica il pubblicato e riporta l'altro (prima taceva)", async () => {
  const ws = setup(http.url);
  const c = await cli("publish", ["--run", RUN, "--scope", "CAT"], ws);
  assert.equal(c.status, 0, c.stdout + c.stderr);
  assert.equal(c.json.executions[0].status, "pubblicato");
  xrayYaml(ws, await closedUrl());
  const p = await cli("publish", ["--run", RUN, "--scope", "P2P"], ws);
  assert.equal(p.json.executions[0].status, "in coda");
  xrayYaml(ws, http.url);
  const v = await cli("verify", ["--run", RUN], ws);
  assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.deepEqual(v.json.executions.map((x) => [x.scope, x.ok]), [["CAT", true]]);
  assert.deepEqual(v.json.queued.map((q) => q.scope), ["P2P"]);
  assert.equal(v.json.complete, false);
});

// trovato sul flusso reale (copia ENEL): un Defect messo in coda da alm_create_defect con Jira giù compariva in verify come
// scope "?" e rendeva complete:false un'esecuzione pubblicata per intero. verify guarda solo gli import in coda.
test("verify: un Defect in coda offline non è uno scope di esecuzione in coda (complete resta true)", async () => {
  const ws = setup(http.url);
  const c = await cli("publish", ["--run", RUN, "--scope", "CAT"], ws);
  assert.equal(c.json.executions[0].status, "pubblicato", c.stdout + c.stderr);
  const q = new OfflineQueue(ws, "ACME");
  q.enqueue({ op: "defect", run: RUN, payload: { defect: { summary: "x", scope: "CAT" } }, error: "rete: giù" });
  q.enqueue({ op: "defect", run: RUN, scope: "P2P", payload: { defect: { summary: "y", scope: "P2P" } }, error: "rete: giù" });
  const v = await cli("verify", ["--run", RUN], ws);
  assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.deepEqual(v.json.queued, []);
  assert.equal(v.json.complete, true);
});

test("server MCP ALM: alm_create_defect in coda offline registra lo scope del Defect nella voce della coda", async () => {
  const ws = setup(http.url);
  const m = startMcp({ JVC_WORKSPACE: ws, JVC_ALM_ADAPTER: "mock", JVC_ALM_MOCK_OFFLINE: "1" });
  try {
    await initialized(m);
    const d = await m.call("alm_create_defect", { summary: "Totale errato", scope: "P2P", run: RUN });
    assert.equal(d.data?.queued, true, d.text);
    const st = (await m.call("alm_queue_status")).data;
    assert.deepEqual(st.items.map((i) => [i.op, i.scope]), [["defect", "P2P"]]);
  } finally { await m.close(); }
});

test("verify senza nulla di pubblicato né in coda: resta exit 1 (publish prima)", async () => {
  const ws = setup(http.url);
  const v = await cli("verify", ["--run", RUN], ws);
  assert.equal(v.status, 1, v.stdout + v.stderr);
  assert.match(v.json.error, /publish prima/);
});
