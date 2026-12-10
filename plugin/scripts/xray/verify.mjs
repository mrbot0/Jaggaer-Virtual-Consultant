// xray verify (§27.5, M13 "Test Execution con evidenze sul passo corretto, leggibile dal QA lead"): rilegge dall'ALM le
// Test Execution pubblicate per il run (runs/<RUN>/xray-published.json) e le confronta col payload del dossier
// (runs/<RUN>/xray-payload.json): per ogni test lo stato e, passo per passo, il numero di evidenze. Sola lettura
// (getExecution dell'adattatore).
//
// CLI: node scripts/xray/verify.mjs --run <RUN> [--scope S] [--customer C] [--workspace <dir>] [--json]
// Exit: 0 coerente, anche con scope ancora in coda offline (`queued`, complete:false; tutto in coda: status "in coda",
//       verified false) · 1 argomenti, configurazione o nulla di pubblicato né in coda · 2 errore di sistema · 3
//       differenze o esecuzione illeggibile.
import { parseArgs } from "../lib/args.mjs";
import { isMain } from "../lib/is-main.mjs";
import { readPayload, readPublished } from "../../mcp/alm-server/queue.mjs";
import { XrayError, xrayContext, failWith } from "./common.mjs";
import { runRefusal } from "../lib/run-code.mjs";

export function compare(expected, actual) {
  const mismatches = [];
  const got = new Map((actual?.tests ?? []).map((t) => [t.testKey, t]));
  for (const t of expected.tests ?? []) {
    if (!t.testKey) continue;
    const a = got.get(t.testKey);
    if (!a) { mismatches.push({ test: t.testKey, what: "assente nell'esecuzione" }); continue; }
    if (a.status !== t.status) mismatches.push({ test: t.testKey, what: "stato", expected: t.status, actual: a.status });
    const exp = (t.steps ?? []).map((s) => s.evidence?.length ?? 0);
    const act = (a.steps ?? []).map((s) => s.evidence ?? 0);
    for (let i = 0; i < Math.max(exp.length, act.length); i++) if ((exp[i] ?? 0) !== (act[i] ?? 0)) mismatches.push({ test: t.testKey, what: `evidenze del passo ${i + 1}`, expected: exp[i] ?? 0, actual: act[i] ?? 0 });
  }
  return mismatches;
}

export async function verify(c, { run, scope = null }) {
  // 18/11/2026 (ciclo di bug fixing): --run è un codice RUN sotto runs/ (prima un --run con risalita leggeva fuori)
  const badRun = runRefusal(c.ws, c.customer, run);
  if (badRun) throw new XrayError(1, badRun);
  const pub = readPublished(c.ws, c.customer, run);
  const doc = readPayload(c.ws, c.customer, run);
  // 10/12/2026 (ciclo 3 di bug fixing): una pubblicazione in coda offline (Jira giù, publish esce con 0: ADR-22) non è un
  // errore di verify. Prima: exit 1 se tutto era in coda, e con uno scope pubblicato e uno in coda il secondo spariva.
  // Ora si verifica ciò che è pubblicato e si riportano gli scope in coda (`queued`, `complete: false`); exit 1 resta
  // solo per "nulla di pubblicato né in coda". Una coda illeggibile non ferma la verifica: va in `warnings`.
  // Contano solo gli import in coda (la pubblicazione dei risultati): un Defect in coda non è un'esecuzione da verificare.
  const warnings = [];
  let pending = [];
  try { pending = c.queue.list().filter((e) => e.status === "pending" && e.op === "import" && e.run === run && (!scope || e.scope === scope)); } catch (err) { warnings.push(`coda offline illeggibile: ${err?.message ?? err}`); }
  const scopes = doc ? Object.entries(pub.scopes ?? {}).filter(([S, p]) => (!scope || S === scope) && p.execution_key && p.imported_at) : [];
  const verifiedScopes = new Set(scopes.map(([S]) => S));
  const queuedBy = new Map();
  for (const e of pending) if (!verifiedScopes.has(e.scope)) queuedBy.set(e.scope ?? "?", [...(queuedBy.get(e.scope ?? "?") ?? []), e.id]);
  const queued = [...queuedBy].sort(([a], [b]) => String(a).localeCompare(String(b))).map(([S, ids]) => ({ scope: S, entries: ids.length, ids }));
  if (!scopes.length && !queued.length) throw new XrayError(1, `nulla di pubblicato per ${run}${scope ? ` (scope ${scope})` : ""}: xray publish prima`);
  // ciclo 2 (stesso difetto, unito al ciclo 3): esito esplicito per il flusso di /nrt push-xray, che esegue verify subito
  // dopo publish — status («in coda» se nulla è ancora verificabile), verified (mai true con scope in coda) e il passo
  // successivo in `next`.
  const next = `retry-queued quando Jira/Xray tornano raggiungibili, poi verify --run ${run}${scope ? ` --scope ${scope}` : ""}`;
  const out = [];
  if (scopes.length) {
    if (typeof c.adapter.getExecution !== "function") throw new XrayError(1, "l'adattatore non legge le esecuzioni");
    await c.adapter.authenticate();
    for (const [S, p] of scopes) {
      const back = await c.adapter.getExecution(p.execution_key);
      const expected = doc.executions?.[S]?.results ?? { tests: [] };
      const mismatches = back ? compare(expected, back) : [{ what: "esecuzione non trovata nell'ALM" }];
      out.push({ scope: S, execution_key: p.execution_key, ok: mismatches.length === 0, tests: expected.tests.length, mismatches });
    }
  }
  const ok = out.every((x) => x.ok);
  const complete = queued.length === 0;
  const status = !out.length ? "in coda" : !ok ? "differenze" : complete ? "coerente" : "coerente, altri scope in coda";
  return { run, ok, verified: out.length > 0 && complete, complete, status, executions: out, queued,
    ...(queued.length ? { note: `in coda offline, non ancora verificabili: ${queued.map((q) => `${q.scope} (${q.entries})`).join(", ")} — ${next}`, next } : {}),
    ...(warnings.length ? { warnings } : {}) };
}

const HELP = `uso: node scripts/xray/verify.mjs --run <RUN> [--scope S] [--customer C] [--workspace <dir>] [--json] [--help]

Rilegge le Test Execution pubblicate del run e le confronta col payload del dossier: stati e numero di evidenze per
passo. Sola lettura. Gli scope ancora in coda offline (Jira giù) sono riportati in "queued" (complete: false,
verified false; tutto in coda: status "in coda"), non sono un errore: retry-queued quando Jira torna, poi di nuovo
verify (passo in "next").

Exit code: 0 coerente o in coda · 1 argomenti o nulla di pubblicato né in coda · 2 errore di sistema · 3 differenze.`;

export async function run(argv, env = process.env) {
  const { opts } = parseArgs(argv);
  const asJson = !!opts.json;
  if (opts.help) { console.log(HELP); return 0; }
  try {
    if (!opts.run) throw new XrayError(1, "richiesto --run <RUN>");
    const c = await xrayContext(opts, env);
    const r = await verify(c, { run: opts.run, scope: opts.scope ?? null });
    console.log(asJson ? JSON.stringify({ ...r }) : [...r.executions.map((x) => `${x.scope} ${x.execution_key}: ${x.ok ? "coerente" : `${x.mismatches.length} differenze — ${x.mismatches.slice(0, 5).map((m) => `${m.test ?? ""} ${m.what}${m.expected !== undefined ? ` (atteso ${m.expected}, letto ${m.actual})` : ""}`).join("; ")}`}`), ...(r.note ? [r.note] : [])].join("\n"));
    return r.ok ? 0 : 3;
  } catch (err) { return failWith(asJson, err); }
}

// exitCode, non process.exit: su Windows (Node 24) process.exit dopo più fetch termina il processo con 0xC0000409
if (isMain(import.meta.url)) run(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e); process.exitCode = 2; });
