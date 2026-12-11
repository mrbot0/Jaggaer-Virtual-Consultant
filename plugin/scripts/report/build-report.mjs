// RPT (K6.6, §29.8, §29.6): report di azione o di test dalla sessione, dal workflow e dal run, con l'esito
// classificato (scripts/report/outcome.mjs, §29.9). Codice RPT.<CLIENTE>.<AAAAMMGG>.<SEQ> assegnato dal DB
// (tabella reports, transazione), file customers/<C>/reports/<codice>.md + .yaml (validato con
// schemas/rpt.schema.json); gli eventi outcome e report si aggiungono al workflow della sessione.
import { readFileSync, mkdirSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { createHash } from "node:crypto";
import YAML from "yaml";
import { parseArgs, fail } from "../lib/args.mjs";
import { isMain } from "../lib/is-main.mjs";
import { validateWith } from "../lib/schemas.mjs";
import { writeFileAtomic } from "../../hooks/lib/fsx.mjs";
import { appendAudit } from "../../hooks/lib/audit.mjs";
import { loadSession, resolveSessionId } from "../admin/session.mjs";
import { loadPlanFile, approvalsFile, readApprovals } from "../admin/approvals.mjs";
import { readEvents, reduce, workflowFile, appendEvent } from "../admin/workflow.mjs";
import { classifyOutcome, matchesExpected } from "./outcome.mjs";
import { openDb } from "../kb/db.mjs";
import { readDataFile, readTextFile, inputBase } from "../lib/text-file.mjs";
import { runResults } from "../lib/run-results.mjs";

export class ReportError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const TEMPLATES = new URL("../../templates/", import.meta.url);
const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, "");
const thousands = (n) => String(Math.round(n ?? 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
const hhmm = (ts) => (typeof ts === "string" ? ts.slice(11, 16) : "--:--");

// WP10a: il template del report è templates/report-<kind>.md (§31.2) se presente; altrimenti lo stesso testo dal codice.
// template: undefined = il file di templates/, null = il testo di riserva del codice, stringa = quel template (test).
const REPORT_FALLBACK = Object.freeze({
  action: "{{id}} — {{title}}\nAmbiente   {{env_line}}\nIntento    {{intent}}\nPiano      {{plan_line}}\nApprovazioni  {{approvals_line}}\nEsecuzione\n{{execution_lines}}\nSorprese   {{surprises}} · Novità: {{novelties}} · Errori: {{errors_line}}\nEsito      {{outcome}} (§29.9) — {{outcome_reason}}\nEntità     {{entities_line}}\nBudget     {{budget_line}}\nLezione    {{lesson}}\nProssimi   {{next_line}}\nEvidenze   {{evidence_line}}\n",
  test: "{{id}} (test) — {{title}} — {{run}} — release {{release}}\nVerdetto   {{verdict_line}}\nEsiti      {{results_line}}\nFallimenti\n{{failures_lines}}\nErrori della piattaforma  {{errors_line}}\nEsito      {{outcome}} (§29.9) — {{outcome_reason}} · Xray {{xray}}\nCopertura  {{coverage_line}}\nEvidenze   {{evidence_line}}\nBudget     {{budget_line}}\nLezioni    {{lesson}}\n",
});
export function reportTemplate(kind, { template } = {}) {
  if (typeof template === "string") return template;
  const k = kind === "action" ? "action" : "test";
  if (template === undefined) { try { return readFileSync(new URL(`report-${k}.md`, TEMPLATES), "utf8"); } catch (err) { if (err.code !== "ENOENT") throw err; } }
  return REPORT_FALLBACK[k];
}

export function fill(tpl, values) {
  const body = tpl.replace(/^<!--[\s\S]*?-->\s*/, "");
  return body.replace(/\{\{(\w+)\}\}/g, (_, k) => (values[k] == null || values[k] === "" ? "—" : String(values[k])));
}

// 11/12/2026 (pa-2, punto aperto 6): il report di test non leggeva gli esiti del run. step-check scrive a piano completato
// o fermato runs/<RUN>/results/<plan_id>.yaml (status green | yellow | stopped; WP09b: un run di select-suite esegue più
// casi), ma results/failures/verdict venivano solo dalla classificazione della sessione (un caso: pass 1 / fail 0 anche
// con piani fermati nel run). Ora, se il run ha esiti: un piano per riga — green ⇒ pass, stopped ⇒ fail (da classificare
// con /nrt triage), yellow ⇒ inconcludente, esito illeggibile ⇒ inconcludente e riportato; il piano della sessione (--plan,
// o il piano attivo se è fra gli esiti) segue la classificazione della sessione (§29.9). Senza esiti: come prima.
const RUN_STATUS = Object.freeze({ green: "pass", stopped: "fail", yellow: "inconclusive" });
function runPlanResults(ws, C, runId, { sessionPlan, explicitPlan, cls }) {
  if (!runId) return null;
  const errors = [];
  const rows = runResults(ws, C, { errors }).filter((r) => r.run === runId);
  const unreadable = errors.filter((e) => e.run === runId);
  if (!rows.length && !unreadable.length) return null;
  const fromCls = cls.completion ? "pass" : cls.outcome === "ERROR-BLOCKING" ? "fail" : "inconclusive";
  const plans = rows.map((r) => (r.plan_id === sessionPlan
    ? { plan_id: r.plan_id, status: r.status || "ignoto", result: fromCls, class: cls.outcome, completed_at: r.completed_at }
    : { plan_id: r.plan_id, status: r.status || "ignoto", result: RUN_STATUS[r.status] ?? "inconclusive", completed_at: r.completed_at }));
  for (const e of unreadable) plans.push({ plan_id: e.plan_id ?? "result.yaml", status: "illeggibile", result: "inconclusive", error: e.error });
  if (explicitPlan && !plans.some((p) => p.plan_id === explicitPlan)) plans.push({ plan_id: explicitPlan, status: "senza esito nel run", result: fromCls, class: cls.outcome });
  return plans.sort((a, b) => a.plan_id.localeCompare(b.plan_id));
}

function sessionErrors(db, code) {
  try {
    return db.prepare("select code, category, message, sessions from errors_raw").all()
      .filter((r) => { try { return JSON.parse(r.sessions).includes(code); } catch { return false; } })
      .map((r) => ({ code: r.code ?? null, category: r.category, message: r.message }));
  } catch { return []; }
}

export async function buildReport(opts) {
  const { ws, sid, kind, planFile = null, title, intent = null, run = null, release = null, expected = {}, observed = {}, understoodError = false,
    assumption = null, userAbort = false, policyAbort = false, lesson = null, next = [], estimated = null, now = new Date() } = opts;
  if (!["action", "test"].includes(kind)) throw new ReportError(1, `kind non valido: ${kind} (action | test)`);
  if (!title) throw new ReportError(1, "titolo mancante");
  const { session, pointer } = loadSession(ws, sid);
  if (!session) throw new ReportError(1, "nessuna sessione con cliente attivo");
  const C = pointer.customer;
  const sesCode = session.session_code ?? session.session_id;
  const info = planFile ? await loadPlanFile(ws, C, planFile) : null;
  if (planFile && !info) throw new ReportError(1, `piano non trovato: ${planFile}`);
  const plan = info?.plan ?? null;
  const wfFile = workflowFile(ws, C, sid);
  const st = reduce(readEvents(wfFile));
  const steps = [...st.steps.values()].sort((a, b) => a.n - b.n);
  const completed = opts.completed ?? (steps.length > 0 && steps.every((s) => s.state === "✓"));
  const evidence = [...new Set(steps.flatMap((s) => (s.note.match(/\bEV-\d+\b/g) ?? [])))];
  mkdirSync(join(ws, "customers", C), { recursive: true });
  const db = openDb(join(ws, "customers", C, "knowledge.db"));
  try {
    // 18/11/2026 (ciclo di bug fixing): una sola voce d'errore scritta come mappa (report.yaml dell'agente) vale come
    // elenco di una voce; prima errors.map mandava in crash il report (exit 2)
    const given = opts.errors ?? sessionErrors(db, sesCode);
    const errors = Array.isArray(given) ? given.filter((e) => e && typeof e === "object") : given && typeof given === "object" ? [given] : [];
    // revisione finale (minore B#6): un passo fermato (✗) da una sorpresa incompatibile registrata da step-check
    const stopped = new Set(steps.filter((s) => s.state === "✗").map((s) => s.n));
    const bs = (Array.isArray(session.surprises) ? session.surprises : []).find((x) => x && x.compat === "incompatibile" && stopped.has(x.step) && (!plan || x.plan === plan.plan_id));
    const blockingSurprise = bs ? { step: bs.step, kind: bs.kind ?? null } : null;
    const cls = classifyOutcome({ expected, observed, errors, policyAbort, userAbort, completed, understoodError, assumption, blockingSurprise });
    const reg = readApprovals(approvalsFile(ws, C, sid));
    const approvals = (reg.records ?? []).filter((r) => r.kind !== "consume" && (!plan || r.plan === plan.plan_id)).map((r) => ({ kind: r.kind, ts: r.ts, ...(r.step ? { step: r.step } : {}), ...(r.approver_declared ? { approver: r.approver_declared } : {}) }));
    const comps = (session.pending?.compensations ?? []).filter((c) => c && typeof c === "object" && (!plan || c.plan === plan.plan_id));
    const entities = comps.map((c) => {
      const note = st.steps.get(c.step)?.note ?? "";
      return { ref: c.ref ?? /\bNRT-[A-Z0-9-]+\b/.exec(note)?.[0] ?? `${c.entity ?? "entità"} (passo ${c.step})`, compensation: c.action ?? c.kind ?? null, status: c.status ?? "pending" };
    });
    const env = session.env ? { id: session.env.id, type: session.env.type, hosts: session.env.allowed_hosts ?? [], verified_at: session.env.verified_at ?? null } : { id: "—", type: "sandbox" };
    const execution = steps.map((s) => ({ n: s.n, status: s.state === "✓" ? "ok" : s.state === "✗" ? "stopped" : s.state === "⏸" ? "waiting" : s.state === "▶" ? "running" : "planned",
      text: [s.desc, s.note].filter(Boolean).join(" — "), evidence: s.note.match(/\bEV-\d+\b/g) ?? [], ...(s.extra.length ? { notes: s.extra } : {}) }));
    const errList = errors.map((e) => ({ code: e.code ?? null, category: e.category, message: e.message ?? "", expected: matchesExpected(e, expected?.error) }));
    const prefix = `RPT.${C}.${ymd(now)}.`;
    const doc = {
      id: null, kind, title, customer: C, scope: session.scope ?? null, session: sesCode, requested_by: "utente", created_at: now.toISOString(), env,
      outcome: { status: cls.outcome, reason: cls.reason, completion: cls.completion, learning_event: cls.learning_event, expected, defect: cls.defect },
      budget: { used: session.budget?.used ?? 0, estimated, total: session.budget?.tokens, by_model: session.budget?.by_model ?? {} },
      evidence, lesson: cls.lesson ? lesson : null, surprises: st.surprises, novelties: 0, errors: errList,
    };
    // K6.7, spreco a livello di report (§29.10): file dell'Atlas aperti quando il summary bastava.
    if (opts.result) {
      const { filesOpenedUnused } = await import("../decide/budget.mjs");
      const { auditFile } = await import("../../hooks/lib/audit.mjs");
      let events = [];
      try { events = readFileSync(auditFile(ws, C, now), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.session === sid); } catch { events = []; }
      doc.waste = { files_opened_unused: filesOpenedUnused(events, opts.result) };
    }
    if (kind === "action") Object.assign(doc, {
      intent, plan: plan ? { plan_id: plan.plan_id, actions: [...new Set((plan.steps ?? []).map((s) => s.action_class).filter(Boolean))], strategy: plan.strategy ?? null } : null,
      approvals, execution, entities, next,
    });
    else {
      const runId = run ?? session.active_plan?.run ?? null;
      const failedStep = steps.find((s) => s.state === "✗")?.n ?? null;
      const expectedErrors = { expected_errors_received: errList.filter((e) => e.expected).length, expected_errors_declared: expected?.error ? 1 : 0 };
      const plans = runPlanResults(ws, C, runId, { sessionPlan: plan?.plan_id ?? session.active_plan?.plan_id ?? null, explicitPlan: plan?.plan_id ?? null, cls });
      if (plans) {
        const n = (r) => plans.filter((p) => p.result === r).length;
        const results = { pass: n("pass"), fail: n("fail"), flaky: 0, inconclusive: n("inconclusive"), ...expectedErrors };
        const failures = plans.filter((p) => p.result !== "pass").map((p) => (p.class
          ? { case: p.plan_id, step: failedStep, status: p.status, class: p.class, defect: cls.defect }
          : { case: p.plan_id, step: null, status: p.status, class: p.status === "illeggibile" ? `esito illeggibile: ${p.error}` : "non classificato: da classificare con /nrt triage", defect: false }));
        Object.assign(doc, { run: runId, release, results, failures, plan_results: plans, coverage: null, xray: { status: cls.xray, defect: cls.defect },
          verdict: { scope: session.scope ?? "—", value: results.fail ? "NO-GO" : results.inconclusive ? "GO CON RISERVE" : "GO" } });
      } else Object.assign(doc, {
        run: runId, release,
        results: { pass: cls.completion ? 1 : 0, fail: cls.outcome === "ERROR-BLOCKING" ? 1 : 0, flaky: 0, inconclusive: cls.completion || cls.outcome === "ERROR-BLOCKING" ? 0 : 1, ...expectedErrors },
        failures: cls.completion ? [] : [{ case: plan?.plan_id ?? title, step: failedStep, class: cls.outcome, defect: cls.defect }],
        coverage: null, xray: { status: cls.xray, defect: cls.defect },
        verdict: { scope: session.scope ?? "—", value: cls.completion ? "GO" : cls.outcome === "ERROR-ENVIRONMENT" ? "GO CON RISERVE" : "NO-GO" },
      });
    }
    const code = db.transaction(() => {
      const row = db.prepare("select max(cast(substr(code, length(?)+1) as integer)) as m from reports where code like ? || '%'").get(prefix, prefix);
      const c = `${prefix}${String((row?.m ?? 0) + 1).padStart(4, "0")}`;
      doc.id = c;
      const v = validateWith("rpt.schema.json", doc);
      if (!v.ok) throw new ReportError(2, `RPT non conforme allo schema: ${v.errors.slice(0, 3).join("; ")}`);
      const dir = join(ws, "customers", C, "reports");
      mkdirSync(dir, { recursive: true });
      const yaml = YAML.stringify(doc);
      const values = {
        id: c, title, run: doc.run, release: release ?? "—",
        env_line: `${env.type} ${C} (${env.id}${env.hosts?.length ? `, host ${env.hosts[0]}` : ""}${env.verified_at ? `, impronta verificata alle ${hhmm(env.verified_at)}` : ""}) · sessione ${sesCode} · richiesto da: utente`,
        intent: intent ? `"${intent}"` : null,
        plan_line: plan ? `${(plan.steps ?? []).length} passi: ${[...new Set((plan.steps ?? []).map((s) => s.action_class).filter(Boolean))].join(" · ")}${plan.strategy ? ` — strategia ${[].concat(plan.strategy).join(" → ")}` : ""}` : null,
        approvals_line: approvals.length ? approvals.map((a) => `${a.kind}${a.step ? ` passo ${a.step}` : ""} ${hhmm(a.ts)}${a.approver ? ` (${a.approver})` : ""}`).join(" · ") : "nessuna",
        execution_lines: execution.map((e) => `  ${e.n} ${e.text}${e.status === "ok" ? "" : ` [${e.status}]`}`).join("\n") || "  —",
        surprises: st.surprises, novelties: 0,
        errors_line: errList.length ? `${errList.length} (${errList.map((e) => `${e.code ?? e.category}${e.expected ? " atteso" : ""}`).join(", ")})` : "0",
        outcome: cls.outcome, outcome_reason: cls.reason,
        entities_line: entities.length ? entities.map((e) => `${e.ref} · compensazione ${e.status === "pending" ? "pendente" : e.status}: ${e.compensation}`).join("; ") : "nessuna",
        budget_line: `${thousands(doc.budget.used)} token${estimated ? ` (stimati ${thousands(estimated)})` : ""} · sessione ${thousands(doc.budget.total)}`,
        lesson: doc.lesson ?? (cls.lesson ? "da scrivere al termine del compito (self-check #9)" : "nessuna: la policy ha funzionato"),
        next_line: next.length ? next.join(" · ") : null,
        evidence_line: `${evidence.length}${evidence.length ? ` (${evidence.join(", ")})` : ""}`,
        verdict_line: doc.verdict ? `scope ${doc.verdict.scope}: ${doc.verdict.value}` : null,
        results_line: doc.results ? `pass ${doc.results.pass} · fail ${doc.results.fail} · flaky ${doc.results.flaky} · inconcludenti ${doc.results.inconclusive} · errori attesi ricevuti come da atteso: ${doc.results.expected_errors_received}/${doc.results.expected_errors_declared}` : null,
        failures_lines: doc.failures?.length ? doc.failures.map((f) => `  ${f.case}  passo ${f.step ?? "—"}  ${f.class}${f.defect ? " → Defect proposto" : ""}`).join("\n") : "  nessuno",
        xray: doc.xray?.status, coverage_line: null,
      };
      const md = fill(reportTemplate(kind), values);
      writeFileAtomic(join(dir, `${c}.yaml`), yaml);
      writeFileAtomic(join(dir, `${c}.md`), md);
      db.prepare(`insert into reports(code,kind,customer,session,scope,plan,run,outcome,xray,completion,learning_event,path,hash,created_at) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(c, kind, C, sesCode, session.scope ?? null, plan?.plan_id ?? null, doc.run ?? null, cls.outcome, cls.xray, cls.completion ? 1 : 0, cls.learning_event ? 1 : 0,
          `customers/${C}/reports/${c}.yaml`, createHash("sha256").update(yaml).digest("hex"), doc.created_at);
      return c;
    }).immediate();
    try { appendEvent(wfFile, "outcome", { status: cls.outcome }, { now }); appendEvent(wfFile, "report", { code }, { now }); } catch { /* il workflow è informativo */ }
    try { appendAudit(ws, { session: sid, customer: C, scope: session.scope ?? null, kind: "run", actor: "build-report", payload: { report: code, outcome: cls.outcome, kind } }); } catch { /* l'audit non cambia il report */ }
    return { code, outcome: cls.outcome, xray: cls.xray, files: [`customers/${C}/reports/${code}.md`, `customers/${C}/reports/${code}.yaml`], report: doc };
  } finally { db.close(); }
}

const HELP = `uso: node scripts/report/build-report.mjs --kind action|test --title <titolo> [--plan <file>] [--intent <testo>]
       [--run <RUN>] [--release <R>] [--expected <json>] [--observed <json>] [--errors <json>] [--understood] [--assumption <testo>]
       [--user-abort] [--policy-abort] [--lesson <LSN>] [--next <testo>] [--estimated <token>] [--session <id>] [--workspace <dir>] [--json]

       [--payload-file <file>] [--intent-file <file>] [--assumption-file <file>] [--next-file <file>]

Compila il report (RPT) dalla sessione, dal workflow e dal run; esito da scripts/report/outcome.mjs (§29.9).
Report di test: se il run (--run, o il run del piano attivo) ha esiti dei piani (runs/<RUN>/results/<plan_id>.yaml di
step-check), results, failures e verdetto vengono da lì, un piano per riga (plan_results): green ⇒ pass, stopped ⇒ fail
(da classificare con /nrt triage), yellow o esito illeggibile ⇒ inconcludente; il piano della sessione segue l'esito
classificato. Verdetto: NO-GO con un fail, GO CON RISERVE con un inconcludente, altrimenti GO.
Dati da file (WP10a giro 1: i guard negano JSON e testo libero in linea negli script del plugin), file del workspace:
  --payload-file <file>   JSON o YAML con uno o più di: title, intent, assumption, next (testo o elenco), expected,
                          observed, errors, lesson, release, run
  --intent-file · --assumption-file · --next-file <file>   testo semplice (UTF-8)
Una voce data sia in linea sia da file è ambigua (exit 1).
Exit: 0 report scritto · 1 argomenti · 2 errore di sistema.`;

// WP10a giro 1 (I3): le voci del report da file (payload JSON/YAML e testi), confinati al workspace. Ogni voce una volta.
const PAYLOAD_KEYS = ["title", "intent", "assumption", "next", "expected", "observed", "errors", "lesson", "release", "run"];
// revisione finale: base = workspace degli hook (inputBase), mai --workspace
async function fileInputs(base, opts) {
  const vals = {};
  const set = (k, v, from) => { if (Object.hasOwn(vals, k) || opts[k] !== undefined) throw new ReportError(1, `${k} data due volte (${from} e un'altra fonte): una sola`); vals[k] = v; };
  if (opts["payload-file"] !== undefined) {
    const d = await readDataFile(base, opts["payload-file"]);
    if (d.error) throw new ReportError(1, `--payload-file: ${d.error}`);
    const extra = Object.keys(d.data).filter((k) => !PAYLOAD_KEYS.includes(k));
    if (extra.length) throw new ReportError(1, `--payload-file: voci sconosciute ${extra.join(", ")} (ammesse: ${PAYLOAD_KEYS.join(", ")})`);
    for (const k of PAYLOAD_KEYS) if (Object.hasOwn(d.data, k)) set(k, d.data[k], "--payload-file");
  }
  for (const k of ["intent", "assumption", "next"]) {
    const f = opts[`${k}-file`];
    if (f === undefined) continue;
    const t = readTextFile(base, f);
    if (t.error) throw new ReportError(1, `--${k}-file: ${t.error}`);
    set(k, t.text, `--${k}-file`);
  }
  return vals;
}

export async function run(argv, env = process.env) {
  const { opts } = parseArgs(argv, { flags: ["understood", "user-abort", "policy-abort"] });
  const asJson = !!opts.json;
  if (opts.help) { console.log(HELP); return 0; }
  const ws = resolvePath(opts.workspace || env.JVC_WORKSPACE || env.CLAUDE_PROJECT_DIR || process.cwd());
  const j = (v, d) => { if (v == null) return d; try { return JSON.parse(v); } catch { throw new ReportError(1, `JSON non valido: ${v}`); } };
  try {
    if (!["action", "test"].includes(opts.kind)) return fail(asJson, 1, "richiesto --kind action|test");
    const sid = resolveSessionId({ workspace: ws, arg: opts.session, env });
    if (!sid) return fail(asJson, 1, "nessuna sessione risolvibile");
    const f = await fileInputs(inputBase(env), opts);
    const obj = (k, v, d) => { if (v === undefined) return d; if (v === null || typeof v !== "object") throw new ReportError(1, `${k}: serve un oggetto o un elenco`); return v; };
    const str = (v) => (v == null ? null : String(v));
    const next = f.next !== undefined ? [].concat(f.next).map(String).filter(Boolean) : opts.next ? [opts.next] : [];
    const r = await buildReport({ ws, sid, kind: opts.kind, planFile: opts.plan ?? null, title: str(f.title) ?? opts.title ?? "Report", intent: str(f.intent) ?? opts.intent ?? null,
      run: str(f.run) ?? opts.run ?? null, release: str(f.release) ?? opts.release ?? null,
      expected: f.expected !== undefined ? obj("expected", f.expected) : j(opts.expected, {}), observed: f.observed !== undefined ? obj("observed", f.observed) : j(opts.observed, {}),
      errors: f.errors !== undefined ? obj("errors", f.errors) : (() => { const e = j(opts.errors, null); return e === null ? null : obj("errors", e); })(), understoodError: !!opts.understood,
      assumption: str(f.assumption) ?? opts.assumption ?? null, userAbort: !!opts["user-abort"], policyAbort: !!opts["policy-abort"], lesson: str(f.lesson) ?? opts.lesson ?? null,
      next, estimated: opts.estimated ? Number(opts.estimated) : null });
    console.log(asJson ? JSON.stringify({ ok: true, code: r.code, outcome: r.outcome, xray: r.xray, files: r.files }) : `${r.code} · ${r.outcome}`);
    return 0;
  } catch (err) {
    if (err instanceof ReportError) return fail(asJson, err.code, err.message);
    return fail(asJson, 2, `errore di sistema: ${err?.message ?? err}`);
  }
}

if (isMain(import.meta.url)) run(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
