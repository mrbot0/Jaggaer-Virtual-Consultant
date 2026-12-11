// 11/12/2026 (punto aperto 1, lasciato da perf-2): una voce della coda offline ALM in stato `uncertain` (invio iniziato
// senza esito registrato) aveva solo `--requeue` (rimetterla pending ⇒ un nuovo invio). Se la verifica nell'ALM dice che
// il Defect o l'import ESISTE, rimetterla in coda aprirebbe un doppione: serve segnarla come inviata.
//   OfflineQueue.markSent(id, { key, by }) · retry-queued --mark-sent <id> --key <KEY> --by <chi>
//   - solo voci uncertain; chiave nella forma dell'ALM; chi ha verificato obbligatorio;
//   - stato registrato nella voce (status sent, key, marked_sent con chi, quando, sessione, stato ed errore di prima);
//   - mai una cancellazione né un invio; il retry non la reinvia; il Defect del finding vede la chiave (nessun secondo);
//   - import: la chiave deve essere l'esecuzione della voce se nota; l'import segnato va in xray-published.json (verify lo
//     rilegge dall'ALM: la verifica manuale si controlla).
// Cartelle temporanee, ALM simulato in memoria: mai dati reali.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { mkWs } from "../helpers/hook-env.mjs";
import { OfflineQueue, readPublished } from "../../mcp/alm-server/queue.mjs";
import { MockAlmAdapter } from "../../mcp/alm-server/mock.mjs";
import { priorPublication } from "../../scripts/xray/defect.mjs";
import { run as retryRun } from "../../scripts/xray/retry-queued.mjs";

const RUN = "RUN.ACME.20261211.0900.P2P";
const qdir = (ws) => join(ws, "customers/ACME/queue");
const qfile = (ws, id) => join(qdir(ws), `${id}.json`);
const mock = () => new MockAlmAdapter({ deployment: "mock", project: "PROJ", defects: { issue_type: "Bug" } }, { env: {} });
const defects = (a) => a.calls.filter((c) => c.op === "createDefect").length;
async function captured(fn) {
  const out = []; const err = [];
  const log = console.log; const error = console.error;
  console.log = (s) => out.push(String(s)); console.error = (s) => err.push(String(s));
  try { return { code: await fn(), out, err }; } finally { console.log = log; console.error = error; }
}
// Voce uncertain come la lascia retryQueued: invio iniziato (in_flight_at) senza esito registrato
function uncertain(ws, id, at = "2026-12-11T09:05:00.000Z") {
  const e = JSON.parse(readFileSync(qfile(ws, id), "utf8"));
  Object.assign(e, { status: "uncertain", attempts: 1, in_flight_at: at, last_error: `esito ignoto: invio iniziato il ${at} senza esito registrato` });
  writeFileSync(qfile(ws, id), `${JSON.stringify(e, null, 2)}\n`);
  return e;
}
function seedDefect(ws) {
  const q = new OfflineQueue(ws, "ACME", { env: {} });
  const { id } = q.enqueue({ op: "defect", run: RUN, payload: { defect: { summary: "Totale errato", scope: "P2P" } }, error: "rete giù", now: new Date(Date.UTC(2026, 11, 11, 9, 0, 0)) });
  return { q, id };
}
function seedImport(ws, { executionKey = "PROJ-77" } = {}) {
  const q = new OfflineQueue(ws, "ACME", { env: {} });
  const payload = { ...(executionKey ? { execution_key: executionKey } : { execution: { summary: "Run P2P", scope: "P2P" } }), results: { tests: [{ testKey: "PROJ-1", status: "PASSED" }] } };
  const { id } = q.enqueue({ op: "import", run: RUN, scope: "P2P", payload, error: "rete giù", now: new Date(Date.UTC(2026, 11, 11, 9, 0, 1)) });
  return { q, id };
}

test("markSent: una voce uncertain di un Defect verificato nell'ALM diventa sent con la chiave, chi e quando; il file resta, il retry non la reinvia e il finding vede la chiave", async () => {
  const ws = mkWs("jvc-qms-def-");
  const { q, id } = seedDefect(ws);
  uncertain(ws, id);
  const now = new Date("2026-12-11T10:00:00.000Z");
  const r = q.markSent(id, { key: "proj-123", by: "Mario Rossi", now });
  assert.equal(r.status, "sent");
  assert.equal(r.key, "PROJ-123", "chiave normalizzata in maiuscolo");
  const e = JSON.parse(readFileSync(qfile(ws, id), "utf8"));
  assert.equal(e.status, "sent");
  assert.equal(e.key, "PROJ-123");
  assert.equal(e.last_error, null);
  assert.equal(e.sent_at, "2026-12-11T09:05:00.000Z", "sent_at = inizio dell'invio verificato");
  assert.equal(e.in_flight_at, undefined);
  assert.equal(e.marked_sent.by, "Mario Rossi");
  assert.equal(e.marked_sent.at, now.toISOString());
  assert.equal(e.marked_sent.previous_status, "uncertain");
  assert.match(e.marked_sent.previous_error, /esito ignoto/);
  assert.equal(e.marked_sent.in_flight_at, "2026-12-11T09:05:00.000Z");
  assert.ok(Object.hasOwn(e.marked_sent, "session"), "sessione registrata (null senza sessione)");
  assert.deepEqual(readdirSync(qdir(ws)), [`${id}.json`], "nessuna cancellazione, nessun file in più");
  const st = q.status();
  assert.deepEqual([st.pending, st.failed, st.sent, st.uncertain ?? 0], [0, 0, 1, 0]);
  const a = mock();
  const again = await q.retryQueued(a);
  assert.equal(defects(a), 0, "nessun invio");
  assert.equal(again.sent.length, 0, JSON.stringify(again));
  const f = join(ws, "customers/ACME/runs", RUN, "defects/F1.json");
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, JSON.stringify({ published: { queued: true, id } }));
  assert.deepEqual(priorPublication(f, q), { key: "PROJ-123", existing: true, via: id }, "nessun secondo Defect per il finding");
});

test("markSent: rifiuti — id non valido, voce assente, voce pending, failed o già sent, chiave non valida, chi mancante; la voce non cambia", () => {
  const ws = mkWs("jvc-qms-ref-");
  const { q, id } = seedDefect(ws);
  const before = readFileSync(qfile(ws, id), "utf8");
  const input = (fn, re) => assert.throws(fn, (e) => e.code === "input" && re.test(e.message), String(re));
  input(() => q.markSent("Q.123", { key: "PROJ-1", by: "MR" }), /non valida/);
  input(() => q.markSent("Q.20261211090000.abcdef", { key: "PROJ-1", by: "MR" }), /assente/);
  input(() => q.markSent(id, { key: "PROJ-1", by: "MR" }), /pending.*retry-queued/);
  assert.equal(readFileSync(qfile(ws, id), "utf8"), before, "pending: invariata");
  uncertain(ws, id);
  const unc = readFileSync(qfile(ws, id), "utf8");
  input(() => q.markSent(id, { key: "non una chiave", by: "MR" }), /chiave/);
  input(() => q.markSent(id, { key: "", by: "MR" }), /chiave/);
  input(() => q.markSent(id, { key: "PROJ-1", by: "" }), /chi/);
  input(() => q.markSent(id, { key: "PROJ-1", by: "   " }), /chi/);
  input(() => q.markSent(id, { key: "PROJ-1", by: "x".repeat(200) }), /chi/);
  assert.equal(readFileSync(qfile(ws, id), "utf8"), unc, "rifiutata: invariata");
  const e = JSON.parse(unc);
  writeFileSync(qfile(ws, id), JSON.stringify({ ...e, status: "failed" }));
  input(() => q.markSent(id, { key: "PROJ-1", by: "MR" }), /failed.*--requeue/);
  writeFileSync(qfile(ws, id), JSON.stringify({ ...e, status: "sent", key: "PROJ-9" }));
  input(() => q.markSent(id, { key: "PROJ-1", by: "MR" }), /sent/);
});

test("markSent import: con l'esecuzione nota la chiave deve essere quella; l'import segnato va in xray-published.json con chi l'ha verificato", () => {
  const ws = mkWs("jvc-qms-imp-");
  const { q, id } = seedImport(ws, { executionKey: "PROJ-77" });
  uncertain(ws, id);
  assert.throws(() => q.markSent(id, { key: "PROJ-78", by: "MR" }), (e) => e.code === "input" && /PROJ-77/.test(e.message));
  assert.equal(JSON.parse(readFileSync(qfile(ws, id), "utf8")).status, "uncertain");
  const r = q.markSent(id, { key: "PROJ-77", by: "MR", now: new Date("2026-12-11T10:00:00.000Z") });
  assert.equal(r.status, "sent");
  assert.equal(r.warnings, undefined, JSON.stringify(r));
  const pub = readPublished(ws, "ACME", RUN).scopes.P2P;
  assert.equal(pub.execution_key, "PROJ-77");
  assert.equal(pub.imported_at, "2026-12-11T09:05:00.000Z");
  assert.equal(pub.via, id);
  assert.equal(pub.marked_sent.by, "MR");
  // esecuzione ignota (l'invio l'avrebbe creata): si accetta la chiave verificata, che NON diventa «creata dal plugin»
  const ws2 = mkWs("jvc-qms-imp2-");
  const s2 = seedImport(ws2, { executionKey: null });
  uncertain(ws2, s2.id);
  s2.q.markSent(s2.id, { key: "PROJ-90", by: "MR" });
  assert.equal(readPublished(ws2, "ACME", RUN).scopes.P2P.execution_key, "PROJ-90");
  assert.ok(!existsSync(join(ws2, "customers/ACME/runs", RUN, "xray-executions.json")), "nessuna provenienza «creata dal plugin» da una dichiarazione umana");
});

test("retry-queued CLI --mark-sent: exit 0 con lo stato registrato e l'audit; senza --key o --by, o su una voce non uncertain, exit 1 e nulla cambia", async () => {
  const ws = mkWs("jvc-qms-cli-");
  const { id } = seedDefect(ws);
  const env = { JVC_ALM_ADAPTER: "mock" };
  const cli = (args) => captured(() => retryRun([...args, "--customer", "ACME", "--workspace", ws, "--json"], env));
  let c = await cli(["--mark-sent", id, "--key", "PROJ-5", "--by", "MR"]);
  assert.equal(c.code, 1, "voce pending: rifiuto");
  assert.equal(JSON.parse(readFileSync(qfile(ws, id), "utf8")).status, "pending");
  // azione senza id (in fondo alla riga): errore d'uso, mai un giro di invio (la voce pending non parte)
  for (const args of [["--key", "PROJ-5", "--by", "MR", "--mark-sent"], ["--requeue"], ["--status", "--requeue", id]]) {
    c = await captured(() => retryRun(["--customer", "ACME", "--workspace", ws, "--json", ...args], env));
    assert.equal(c.code, 1, `${args.join(" ")}: ${c.out.join("\n")}`);
    assert.equal(JSON.parse(readFileSync(qfile(ws, id), "utf8")).status, "pending", args.join(" "));
  }
  uncertain(ws, id);
  c = await cli(["--mark-sent", id, "--by", "MR"]);
  assert.equal(c.code, 1, c.out.join("\n"));
  c = await cli(["--mark-sent", id, "--key", "PROJ-5"]);
  assert.equal(c.code, 1, c.out.join("\n"));
  assert.equal(JSON.parse(readFileSync(qfile(ws, id), "utf8")).status, "uncertain");
  c = await cli(["--mark-sent", id, "--key", "PROJ-5", "--by", "MR"]);
  assert.equal(c.code, 0, c.out.join("\n") + c.err.join("\n"));
  const j = JSON.parse(c.out.at(-1));
  assert.equal(j.ok, true);
  assert.equal(j.status, "sent");
  assert.equal(j.key, "PROJ-5");
  assert.equal(j.marked_sent.by, "MR");
  const e = JSON.parse(readFileSync(qfile(ws, id), "utf8"));
  assert.equal(e.status, "sent");
  const auditDir = join(ws, "customers/ACME/audit");
  const lines = existsSync(auditDir) ? readdirSync(auditDir, { recursive: true }).filter((f) => /\.jsonl$/.test(f)).flatMap((f) => readFileSync(join(auditDir, f), "utf8").split("\n").filter(Boolean)) : [];
  assert.ok(lines.some((l) => /xray-retry-queued-mark-sent/.test(l) && l.includes(id) && l.includes("PROJ-5")), lines.join("\n"));
  const st = await cli(["--status"]);
  assert.equal(st.code, 0);
  assert.equal(JSON.parse(st.out.at(-1)).sent, 1);
});
