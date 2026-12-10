// 10/12/2026 (perf-2, punto 4 — fallimenti silenziosi rimasti): la coda offline dell'ALM (mcp/alm-server/queue.mjs).
// Regola dell'utente: «quando va in errore non si deve bloccare subito ma deve fare quello che può e tracciare l'errore».
//   1. un errore di AUTENTICAZIONE segnava TUTTE le voci come failed (definitive): ora restano pending (si ripetono
//      dopo aver sistemato le credenziali) e l'errore è in auth_error;
//   2. list() scartava in silenzio le voci illeggibili: ora sono riportate (status, retry, CLI) e una voce illeggibile
//      citata da un Defect non vale come «sparita» (nessuna ripubblicazione: Defect doppio);
//   3. un salvataggio non riuscito DOPO un invio riuscito interrompeva il giro e lasciava la voce pending (il retry
//      successivo apriva un secondo Defect): ora lo stato «inviata» si registra in modo robusto (file a lato) e il giro
//      prosegue; se nemmeno quello riesce, il marcatore «in volo» rende la voce «uncertain» e non si reinvia da sola.
// Cartelle temporanee, ALM simulato in memoria: mai dati reali.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { mkWs } from "../helpers/hook-env.mjs";
import { OfflineQueue } from "../../mcp/alm-server/queue.mjs";
import { MockAlmAdapter } from "../../mcp/alm-server/mock.mjs";
import { AlmError } from "../../mcp/alm-server/adapter.mjs";
import { priorPublication } from "../../scripts/xray/defect.mjs";
import { run as retryRun } from "../../scripts/xray/retry-queued.mjs";

const RUN = "RUN.ACME.20261210.0900.P2P";
const qdir = (ws) => join(ws, "customers/ACME/queue");
const mock = () => new MockAlmAdapter({ deployment: "mock", project: "PROJ", defects: { issue_type: "Bug" } }, { env: {} });
const defects = (a) => a.calls.filter((c) => c.op === "createDefect").length;
function seed(ws, n = 3) {
  const q = new OfflineQueue(ws, "ACME", { env: {} });
  const ids = [];
  for (let i = 0; i < n; i++) ids.push(q.enqueue({ op: "defect", run: RUN, payload: { defect: { summary: `Totale errato ${i}`, scope: "P2P" } }, error: "rete giù", now: new Date(Date.UTC(2026, 11, 10, 9, 0, i)) }).id);
  return { q, ids };
}
async function captured(fn) {
  const out = []; const err = [];
  const log = console.log; const error = console.error;
  console.log = (s) => out.push(String(s)); console.error = (s) => err.push(String(s));
  try { return { code: await fn(), out, err }; } finally { console.log = log; console.error = error; }
}

test("auth: credenziali rifiutate ⇒ le voci restano pending (prima: tutte failed, definitive) e l'errore è in auth_error; con le credenziali giuste partono", async () => {
  const ws = mkWs("jvc-q-auth-");
  const { q, ids } = seed(ws, 3);
  const a = mock();
  a.authenticate = async () => { throw new AlmError("auth", "POST /rest/api/2/myself: HTTP 401 credenziali non valide", { status: 401 }); };
  const r = await q.retryQueued(a);
  assert.equal(r.failed.length, 0, JSON.stringify(r));
  assert.match(r.auth_error, /401/);
  assert.deepEqual(r.still_queued.map((x) => x.id).sort(), [...ids].sort());
  const st = q.status();
  assert.deepEqual([st.pending, st.failed, st.sent], [3, 0, 0]);
  assert.equal(defects(a), 0, "nessun invio senza autenticazione");
  const ok = mock();
  const r2 = await q.retryQueued(ok);
  assert.equal(r2.sent.length, 3, JSON.stringify(r2));
  assert.equal(defects(ok), 3);
});

test("auth: un 401 a metà giro (token scaduto) ⇒ quella voce e le successive restano pending, non failed", async () => {
  const ws = mkWs("jvc-q-auth2-");
  const { q } = seed(ws, 3);
  const a = mock();
  const real = a.createDefect.bind(a);
  let n = 0;
  a.createDefect = async (d) => { n++; if (n === 2) throw new AlmError("auth", "POST /rest/api/2/issue: HTTP 401", { status: 401 }); return real(d); };
  const r = await q.retryQueued(a);
  assert.equal(r.sent.length, 1, JSON.stringify(r));
  assert.equal(r.failed.length, 0);
  assert.match(r.auth_error, /401/);
  assert.equal(q.status().pending, 2);
});

test("list/status/retry: una voce illeggibile è riportata (prima: sparita in silenzio) e le altre partono", async () => {
  const ws = mkWs("jvc-q-unr-");
  const { q } = seed(ws, 2);
  writeFileSync(join(qdir(ws), "Q.20261210090500.abcdef.json"), "{ \"id\": \"Q.20261210090500.abcdef\", \"status\": \"pend");
  assert.equal(q.list().length, 2, "list() resta compatibile: solo le voci leggibili");
  const st = q.status();
  assert.equal(st.unreadable.length, 1, JSON.stringify(st));
  assert.match(st.unreadable[0].file, /Q\.20261210090500\.abcdef\.json$/);
  const r = await q.retryQueued(mock());
  assert.equal(r.sent.length, 2);
  assert.equal(r.unreadable.length, 1, JSON.stringify(r));
});

test("defect priorPublication: la voce citata dal Defect è illeggibile ⇒ rifiuto (prima: «sparita» ⇒ secondo Defect)", () => {
  const ws = mkWs("jvc-q-prior-");
  const q = new OfflineQueue(ws, "ACME", { env: {} });
  mkdirSync(qdir(ws), { recursive: true });
  writeFileSync(join(qdir(ws), "Q.20261210090500.abcdef.json"), "{ rotto");
  const f = join(ws, "customers/ACME/runs", RUN, "defects/F1.json");
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, JSON.stringify({ published: { queued: true, id: "Q.20261210090500.abcdef" } }));
  assert.throws(() => priorPublication(f, q), (e) => e.code === 2 && /illeggibile/.test(e.message));
});

test("salvataggio non riuscito dopo un invio riuscito ⇒ il giro prosegue, lo stato «inviata» resta (file a lato) e il retry non reinvia (prima: giro interrotto, voce pending ⇒ Defect doppio)", async () => {
  const ws = mkWs("jvc-q-save-");
  const { ids } = seed(ws, 3);
  class Flaky extends OfflineQueue {
    save(e) { if (e.id === ids[0] && e.status === "sent") { const err = new Error("EPERM: operation not permitted, rename"); err.code = "EPERM"; throw err; } return super.save(e); }
  }
  const q = new Flaky(ws, "ACME", { env: {} });
  const a = mock();
  const r = await q.retryQueued(a);
  assert.equal(r.sent.length, 3, JSON.stringify(r));
  assert.equal(defects(a), 3);
  assert.equal(r.unrecorded.length, 0, "registrato dal file a lato");
  assert.ok(readdirSync(qdir(ws)).some((f) => f === `${ids[0]}.sent.json`), readdirSync(qdir(ws)).join(","));
  const plain = new OfflineQueue(ws, "ACME", { env: {} });
  assert.equal(plain.list().find((e) => e.id === ids[0]).status, "sent");
  const again = await plain.retryQueued(a);
  assert.equal(again.sent.length, 0, JSON.stringify(again));
  assert.equal(defects(a), 3, "nessun secondo Defect");
});

test("salvataggio e file a lato entrambi impossibili ⇒ unrecorded (tracciato) e la voce diventa uncertain: mai reinviata da sola; --requeue la rimette in coda", async () => {
  const ws = mkWs("jvc-q-save2-");
  const { ids } = seed(ws, 2);
  class Broken extends OfflineQueue {
    save(e) { if (e.id === ids[0] && e.status === "sent") throw new Error("ENOSPC: no space left on device"); return super.save(e); }
    saveSentSidecar() { throw new Error("ENOSPC: no space left on device"); }
  }
  const q = new Broken(ws, "ACME", { env: {} });
  const a = mock();
  const r = await q.retryQueued(a);
  assert.equal(r.sent.length, 2, JSON.stringify(r));
  assert.equal(r.unrecorded.length, 1);
  assert.equal(r.unrecorded[0].id, ids[0]);
  assert.match(r.unrecorded[0].key, /^PROJ-\d+$/);
  const plain = new OfflineQueue(ws, "ACME", { env: {} });
  const again = await plain.retryQueued(a);
  assert.equal(defects(a), 2, "la voce con esito ignoto non si reinvia");
  assert.equal(again.uncertain.length, 1, JSON.stringify(again));
  const e = plain.list().find((x) => x.id === ids[0]);
  assert.equal(e.status, "uncertain");
  // il Defect resta «già pubblicato o in coda» per priorPublication: nessuna ripubblicazione automatica
  const f = join(ws, "customers/ACME/runs", RUN, "defects/F1.json");
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, JSON.stringify({ published: { queued: true, id: ids[0] } }));
  assert.equal(priorPublication(f, plain)?.existing, true);
  // decisione umana dopo la verifica nell'ALM
  const rq = plain.requeue(ids[0]);
  assert.equal(rq.status, "pending");
  assert.equal(plain.list().find((x) => x.id === ids[0]).status, "pending");
});

test("retry-queued CLI: voci illeggibili ⇒ ok:false, partial:true ed exit 2 con l'errore su stderr; la voce illeggibile resta sul disco", async () => {
  const ws = mkWs("jvc-q-cli-");
  seed(ws, 1);
  writeFileSync(join(qdir(ws), "Q.20261210090500.abcdef.json"), "{ rotto");
  const env = { JVC_ALM_ADAPTER: "mock" };
  const c = await captured(() => retryRun(["--customer", "ACME", "--workspace", ws, "--json"], env));
  assert.equal(c.code, 2, c.out.join("\n") + c.err.join("\n"));
  const j = JSON.parse(c.out.at(-1));
  assert.equal(j.ok, false); assert.equal(j.partial, true);
  assert.equal(j.sent.length, 1);
  assert.equal(j.unreadable.length, 1);
  assert.ok(c.err.some((l) => /illeggibil/.test(l)), c.err.join("\n"));
  assert.ok(existsSync(join(qdir(ws), "Q.20261210090500.abcdef.json")), "la voce illeggibile resta sul disco (nessuna cancellazione)");
  assert.equal(readFileSync(join(qdir(ws), "Q.20261210090500.abcdef.json"), "utf8"), "{ rotto");
});
