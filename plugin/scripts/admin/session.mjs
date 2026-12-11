// Stato di sessione (§45.1, §56.2): risoluzione della sessione, lettura,
// scrittura atomica validata, cella consentita (§31.4) e CLI `use`.
// Nessun import pesante in testa: gli hook importano questo modulo e non
// devono caricare il modulo del DB (node:sqlite; solo `use customer --new` apre il DB).
import { existsSync, readFileSync, mkdirSync, writeFileSync, readdirSync, copyFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs, fail } from "../lib/args.mjs";
import { isMain } from "../lib/is-main.mjs";
import { validateWith } from "../lib/schemas.mjs";
import { writeFileAtomic, withFileLock } from "../../hooks/lib/fsx.mjs";
import {
  isSafeSessionId, readCurrentSession, readPointer, writePointer, writeCurrentSession,
  sessionDir, sessionFile, pointerFile, invocationsFile, CUSTOMER_RE,
} from "../../hooks/lib/workspace.mjs";
import { appendAudit } from "../../hooks/lib/audit.mjs";
import { xrayPin } from "../../hooks/lib/alm.mjs";
import { readJsonl } from "../../hooks/lib/state-summary.mjs";
import { openFrom, closeOpen, OPEN_TTL_MS, sessionTtlMs } from "../../hooks/lib/invocations.mjs";
import { checkSessionText, parseSessionText } from "../../hooks/lib/session-state.mjs";
import { reservedSnapshot } from "../../hooks/lib/reserved-hosts.mjs";

const REGISTRY = JSON.parse(readFileSync(new URL("../../schemas/registry.json", import.meta.url), "utf8"));
export const SCOPES = REGISTRY.scopes;
export const MODES = ["nrt", "config", "ops", "diag", "esplorazione"];
const MODE_ALIASES = { configurazione: "config", configuration: "config", operativa: "ops", operations: "ops", diagnosi: "diag", diagnosis: "diag", collaudo: "nrt", esplora: "esplorazione", explore: "esplorazione", exploration: "esplorazione" };
export const DEFAULT_BUDGET = 200000;
const CUSTOMER_DIRS = ["lessons", "decisions", "outcomes", "observations", "epistemic", "contradictions", "runs", "reports", "evidence"];

export function pluginVersion() {
  try { return JSON.parse(readFileSync(new URL("../../.claude-plugin/plugin.json", import.meta.url), "utf8")).version; } catch { return "0.0.0"; }
}

// --session > JVC_SESSION_ID > <workspace>/.jvc/current-session. Un valore
// "${CLAUDE_SESSION_ID}" non sostituito dal comando vale come assente.
export function resolveSessionId({ workspace, arg, env = process.env } = {}) {
  const pick = (v) => (typeof v === "string" && !/^\$\{.*\}$/.test(v) && v.trim() !== "" ? v.trim() : null);
  const explicit = pick(arg) ?? pick(env.JVC_SESSION_ID);
  if (explicit) return isSafeSessionId(explicit) ? explicit : null;
  return workspace ? readCurrentSession(workspace) : null;
}

export function validateSession(obj) { return validateWith("session.schema.json", obj); }

export function loadSession(ws, sid) {
  const pointer = readPointer(ws, sid);
  if (!pointer?.customer) return { pointer, session: null, file: null };
  const file = sessionFile(ws, pointer.customer, sid);
  if (!existsSync(file)) return { pointer, session: null, file };
  // Stesso predicato degli hook (F1): JSON + schema + coerenza col puntatore.
  return { pointer, session: parseSessionText(readFileSync(file, "utf8"), { customer: pointer.customer, sid }), file };
}

// perf-2: lettura della sessione per un controllo d'isolamento del cliente (§46.4). Nessuna sessione risolta ⇒ come prima
// (nessun vincolo dalla sessione); sessione risolta ma illeggibile (puntatore o session.json corrotto) ⇒ errore con code 3:
// il cliente non è verificabile, quindi si rifiuta (fail-closed) invece di trattarla come «nessuna sessione».
export class SessionIsolationError extends Error {
  constructor(message) { super(message); this.name = "SessionIsolationError"; this.code = 3; }
}
export function sessionForIsolation(ws, sid) {
  if (!sid) return { pointer: null, session: null, file: null };
  try { return loadSession(ws, sid); } catch (err) {
    throw new SessionIsolationError(`sessione ${sid} illeggibile (${String(err?.message ?? err).split("\n")[0].slice(0, 160)}): isolamento del cliente non verificabile, operazione rifiutata (§46.4) — riparare la sessione (health-keeper) o reimpostarla con use`);
  }
}

// Valida PRIMA di scrivere; poi tmp + rename nella stessa cartella.
export function saveSession(file, session) {
  const obj = { ...session, updated_at: new Date().toISOString() };
  const v = validateSession(obj);
  if (!v.ok) throw new Error(`session.json non valido: ${v.errors.join("; ")}`);
  writeFileAtomic(file, `${JSON.stringify(obj, null, 2)}\n`);
  return obj;
}

// Read-modify-write sotto lock (hook e CLI possono scrivere in parallelo).
export function updateSession(file, mutate) {
  return withFileLock(`${file}.lock`, () => {
    const s = JSON.parse(readFileSync(file, "utf8"));
    const r = mutate(s);
    return saveSession(file, r && typeof r === "object" ? r : s);
  });
}

// La cella di §31.4: scope del cliente (C, L) + prodotto (S) in lettura, handoff
// in cui lo scope compare, INT possedute (XSC/integrations, lettura), cartelle
// di lavoro del cliente, test dello scope, inbox dello scope, la sessione.
export function computeAllowedPaths(customer, scope, { sessionId } = {}) {
  if (!customer) return [];
  const C = customer;
  const out = [];
  if (scope) {
    const S = scope;
    out.push(
      `product/kb/scopes/${S}/**`, `product/kb/handoffs/*${S}*`,
      `customers/${C}/kb/scopes/${S}/**`, `customers/${C}/kb/handoffs/*${S}*`,
      `customers/${C}/kb/scopes/XSC/integrations/**`,
      `customers/${C}/tests/**/${S}/**`, `customers/${C}/_inbox/${S}/**`,
    );
  }
  for (const d of CUSTOMER_DIRS) out.push(`customers/${C}/${d}/**`);
  // 19/11/2026 (ciclo 4: customer-profiler legge l'ambiente, il self-check falliva il controllo 2; decisione dell'utente: i
  // file di ambiente sono scrivibili dagli agenti): il resto di config/ resta protetto da guard-config-scope
  out.push(`customers/${C}/config/environments.yaml`);
  if (sessionId) out.push(`customers/${C}/.sessions/${sessionId}/**`);
  return [...new Set(out)];
}

export function newSession({ sid, customer, scope = null, mode = "nrt", pluginVersion: pv = pluginVersion(), knowledgeVersion = null, budget } = {}) {
  return {
    session_id: sid,
    customer,
    scope,
    mode,
    env: null,
    budget: budget ? structuredClone(budget) : { tokens: DEFAULT_BUDGET, used: 0, by_model: { haiku: 0, sonnet: 0, opus: 0 } },
    allowed_paths: computeAllowedPaths(customer, scope, { sessionId: sid }),
    pending: { compensations: [], approvals: [], questions: [], expected_outcomes: [] },
    surprises: [],
    ledger: { invocations: [], trace_blocks: {} },
    hypotheses_file: `.sessions/${sid}/hypotheses.yaml`,
    blackboard_dir: `.sessions/${sid}/blackboard/`,
    last_compact_summary: null,
    knowledge_version: knowledgeVersion,
    plugin_version: pv,
    updated_at: new Date().toISOString(),
  };
}

// Struttura cliente di §8.2 (idempotente: non sovrascrive nulla).
function createCustomerSkeleton(custDir) {
  const leaves = [
    "profile", "kb/handoffs", ...SCOPES.map((s) => `kb/scopes/${s}`),
    "analysis/patterns", "analysis/playbooks", "analysis/briefings", "analysis/rules",
    "observations", "lessons", "decisions", "outcomes", "epistemic", "contradictions",
    "clusters", "tests", "runs", "evidence", "reports", "audit", "config", "_inbox",
  ];
  for (const d of leaves) {
    mkdirSync(join(custDir, d), { recursive: true });
    const keep = join(custDir, d, ".gitkeep");
    if (!existsSync(keep)) writeFileSync(keep, "");
  }
  mkdirSync(join(custDir, ".sessions"), { recursive: true });
  const gi = join(custDir, ".gitignore");
  if (!existsSync(gi)) writeFileSync(gi, ".sessions/\n.auth/\nknowledge.db-wal\nknowledge.db-shm\n");
}

async function readKnowledgeVersion(dbPath, { create }) {
  if (!create && !existsSync(dbPath)) return null;
  if (create) {
    const { openDb } = await import("../kb/db.mjs");
    const db = openDb(dbPath);
    try { return db.prepare("select value from meta where key='knowledge_version'").get()?.value ?? null; } finally { db.close(); }
  }
  try {
    const { default: Database } = await import("../kb/sqlite.mjs");
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try { return db.prepare("select value from meta where key='knowledge_version'").get()?.value ?? null; } finally { db.close(); }
  } catch { return null; }
}

class CliError extends Error { constructor(code, msg, extra = {}) { super(msg); this.code = code; this.extra = extra; } }

function parseBudget(v) {
  const m = /^(\d+)(k)?$/i.exec(String(v ?? "").trim());
  if (!m) throw new CliError(1, `budget non valido: ${v} (intero positivo, es. 200000 o 200k)`);
  const n = Number(m[1]) * (m[2] ? 1000 : 1);
  if (!Number.isSafeInteger(n) || n < 1) throw new CliError(1, `budget non valido: ${v}`);
  return n;
}

// Chi ha eseguito la CLI (fix round 1 #4): la sessione principale di Claude
// Code (CLAUDECODE=1 nell'ambiente dei suoi comandi) o un terminale. La CLI non
// sa se a chiamarla è "il manager": l'audit registra solo ciò che può sapere.
export const actorOf = (env = process.env) => (env.CLAUDECODE === "1" ? "main-session" : "cli");

// Stato illeggibile ⇒ errore utente (exit 1) con la via di riparazione (#16).
function loadOrExplain(ws, sid) {
  try { return loadSession(ws, sid); } catch (err) {
    const why = String(err.message).replace(/^stato di sessione illeggibile:\s*/, "");
    throw new CliError(1, `stato di sessione illeggibile (${why}): riparalo con \`use customer <ID>\` (ne resta una copia .corrupt-<data>)`);
  }
}

function requireActive(ws, sid) {
  const { pointer, session, file } = loadOrExplain(ws, sid);
  if (!pointer?.customer) throw new CliError(1, "nessun cliente attivo: esegui prima `use customer <ID>`");
  if (!session) throw new CliError(1, `session.json assente per il cliente ${pointer.customer}: riesegui \`use customer ${pointer.customer}\``);
  return { pointer, session, file };
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");
function backupCorrupt(file) {
  const to = `${file}.corrupt-${stamp()}`;
  copyFileSync(file, to);
  return to;
}

// session.json di questa sessione presso ogni cliente, giudicati con il
// predicato condiviso (F1): { customer, file, session } oppure
// { customer, file, corrupt: true, reason, parsed }.
function sessionsOf(ws, sid) {
  let dirs = [];
  try { dirs = readdirSync(join(ws, "customers")).filter((c) => CUSTOMER_RE.test(c)); } catch { return []; }
  const out = [];
  for (const c of dirs) {
    const file = sessionFile(ws, c, sid);
    if (!existsSync(file)) continue;
    let text;
    try { text = readFileSync(file, "utf8"); } catch (err) { out.push({ customer: c, file, corrupt: true, reason: err.message, parsed: null }); continue; }
    const r = checkSessionText(text, { customer: c, sid });
    out.push(r.ok ? { customer: c, file, session: r.session } : { customer: c, file, corrupt: true, reason: r.reason, parsed: r.parsed });
  }
  return out;
}

// Sotto-compiti dispatchati da guard-budget e non ancora chiusi da subagent-trace (#8).
function openTasks(ws, customer, sid, session) {
  return openFrom(readJsonl(invocationsFile(ws, customer, sid)), session?.ledger?.invocations ?? [], { ttlMs: sessionTtlMs(sessionDir(ws, customer, sid)) }).map((i) => i.task_id ?? `#${i.seq}`);
}
function refuseOpenTasks(open, what) {
  if (open.length) throw new CliError(3, `${open.length} sotto-compiti aperti (${open.join(", ")}): attendi la chiusura dei sotto-compiti aperti prima di cambiare ${what}`, { open_tasks: open });
}

// Il budget è della sessione, non del cliente (#9): tokens dallo stato vivo
// (la sessione che si lascia, poi il puntatore, poi la sessione aggiornata più
// di recente); used e by_model = il massimo noto fra puntatore e session.json.
function mergedBudget(candidates, live) {
  const ok = candidates.filter((b) => b && Number.isInteger(b.used) && Number.isInteger(b.tokens));
  const base = live ?? ok[0];
  if (!base) return null;
  const by_model = { haiku: 0, sonnet: 0, opus: 0 };
  for (const b of ok) for (const [k, n] of Object.entries(b.by_model ?? {})) if (Number.isInteger(n) && n > (by_model[k] ?? 0)) by_model[k] = n;
  return { tokens: base.tokens, used: Math.max(0, ...ok.map((b) => b.used)), by_model };
}

// Codice di sessione (§5.3 "Run e sessioni": SES.<CLIENTE>.<AAAAMMGG>.<SEQ>, SEQ di 3 cifre): è il
// riferimento che lezioni e DEC citano (§21.1); la cartella resta per session_id di runtime. SEQ =
// successivo per (cliente, data UTC) fra i session_code dei session.json del cliente; calcolato e
// scritto sotto il lock del cliente (customers/<C>/.sessions/.session-code.lock).
export const SESSION_CODE_RE = /^SES\.([A-Z0-9]{4})\.(\d{8})\.(\d{3})$/;
export function nextSessionCode(ws, customer, date = new Date()) {
  const day = date.toISOString().slice(0, 10).replace(/-/g, "");
  let max = 0;
  let dirs = [];
  try { dirs = readdirSync(join(ws, "customers", customer, ".sessions"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { dirs = []; }
  for (const d of dirs) {
    let code = null;
    try { code = JSON.parse(readFileSync(join(ws, "customers", customer, ".sessions", d, "session.json"), "utf8")).session_code; } catch { continue; }
    const m = typeof code === "string" ? SESSION_CODE_RE.exec(code) : null;
    if (m && m[1] === customer && m[2] === day) max = Math.max(max, Number(m[3]));
  }
  if (max >= 999) throw new CliError(2, `codici di sessione esauriti per ${customer} il ${day}`);
  return `SES.${customer}.${day}.${String(max + 1).padStart(3, "0")}`;
}
const withSessionCodeLock = (ws, customer, fn) => {
  const dir = join(ws, "customers", customer, ".sessions");
  mkdirSync(dir, { recursive: true });
  return withFileLock(join(dir, ".session-code.lock"), fn, { timeoutMs: 5000 });
};

async function useCustomer(ws, sid, id, { create, actor }) {
  if (typeof id !== "string" || !CUSTOMER_RE.test(id)) throw new CliError(1, `codice cliente non valido: ${id} (4 caratteri A-Z 0-9)`);
  const custDir = join(ws, "customers", id);
  if (!existsSync(custDir) && !create) throw new CliError(1, `cliente inesistente: ${id} (usa --new per crearlo)`);
  // Puntatore corrotto (#16): se ne tiene una copia e il cliente precedente è
  // sconosciuto; allora (come senza cliente nel puntatore) si controllano TUTTI
  // gli altri clienti che hanno uno stato per questa sessione.
  let pointer = null;
  let pointerBackup = null;
  try { pointer = readPointer(ws, sid); } catch { pointerBackup = backupCorrupt(pointerFile(ws, sid)); }
  const prev = pointer?.customer ?? null;
  const all = sessionsOf(ws, sid);
  const toCheck = prev ? (prev !== id ? all.filter((x) => x.customer === prev) : []) : all.filter((x) => x.customer !== id);
  const comps = [];
  const open = [];
  for (const x of toCheck) {
    if (x.corrupt) throw new CliError(3, `session.json del cliente ${x.customer} illeggibile: non si sa se ha compensazioni pendenti. Riparalo con \`use customer ${x.customer}\` prima di cambiare cliente`, { unreadable: [x.customer] });
    comps.push(...(x.session.pending?.compensations ?? []));
    open.push(...openTasks(ws, x.customer, sid, x.session));
  }
  if (comps.length) {
    const from = toCheck.map((x) => x.customer).join(", ");
    throw new CliError(3, `il cliente ${from} ha ${comps.length} compensazioni pendenti: chiudile prima di cambiare cliente («compensa tutto» o «lascia <entità>», elenco con /jaggaer-virtual-consultant:vc status)`, { pending_compensations: comps });
  }
  refuseOpenTasks(open, "cliente");
  if (create) createCustomerSkeleton(custDir);
  const knowledgeVersion = await readKnowledgeVersion(join(custDir, "knowledge.db"), { create });
  const file = sessionFile(ws, id, sid);
  const dir = sessionDir(ws, id, sid);
  mkdirSync(join(dir, "blackboard"), { recursive: true });
  if (!existsSync(join(dir, "hypotheses.yaml"))) writeFileSync(join(dir, "hypotheses.yaml"), "hypotheses: []\n");
  // session.json del cliente scelto corrotto (#16): copia di backup, poi stato nuovo.
  const target = all.find((x) => x.customer === id);
  const sessionBackup = target?.corrupt ? backupCorrupt(file) : null;
  const readable = all.filter((x) => !x.corrupt);
  const prevLive = prev ? readable.find((x) => x.customer === prev)?.session.budget : null;
  const newest = [...readable].sort((a, b) => String(b.session.updated_at).localeCompare(String(a.session.updated_at)))[0]?.session.budget;
  // Anche i budget leggibili di stati corrotti contano per il massimo di `used` (F1).
  const salvaged = all.filter((x) => x.corrupt && x.parsed?.budget).map((x) => x.parsed.budget);
  const budget = mergedBudget([pointer?.budget, ...readable.map((x) => x.session.budget), ...salvaged], prevLive ?? pointer?.budget ?? newest ?? null);
  let session;
  // Il codice si conserva: dallo stato leggibile, o recuperato da uno stato corrotto ma analizzabile.
  const keepCode = (c) => (typeof c === "string" && SESSION_CODE_RE.exec(c)?.[1] === id ? c : null);
  // 10/12/2026 (ciclo 3 di bug fixing, AVVA → ENEL → AVVA nella stessa sessione): tornando su un cliente il suo
  // session.json si riprendeva com'era — ambiente verificato, URL e mappa della pagina vista prima (il browser intanto era
  // sull'altro tenant e guard-environment legge current_url), lettura trasversale di un dispatch chiuso, esplorazione
  // aperta da una frase già consumata. Al ritorno (cliente diverso dal precedente) si azzera lo stato legato al browser e
  // ai dispatch; scope, budget, pendenze, piano e ambiente dichiarato restano. Riselezionare lo stesso cliente non azzera.
  const reset = [];
  const resetStale = (s) => {
    if (s.env && typeof s.env === "object" && (s.env.verified || s.env.verified_at)) { s.env = { ...s.env, verified: false, verified_at: null, signals: {} }; reset.push("env_verification"); }
    const b = s.browser && typeof s.browser === "object" ? s.browser : null;
    if (b && (b.current_url || b.tab || b.snapshot)) { const { snapshot: _snap, ...rest } = b; s.browser = { ...rest, current_url: null, tab: null, updated_by: "use-customer" }; reset.push("browser"); }
    if (s.cross_read && typeof s.cross_read === "object" && Object.keys(s.cross_read).length) { delete s.cross_read; reset.push("cross_read"); }
    if (s.mode === "esplorazione") { s.mode = "nrt"; s.mode_approval = null; reset.push("mode_esplorazione"); }
  };
  session = withSessionCodeLock(ws, id, () => {
    if (target && !target.corrupt) {
      const code = keepCode(target.session.session_code) ?? nextSessionCode(ws, id);
      return updateSession(file, (s) => {
        s.alm = { ...(s.alm && typeof s.alm === "object" ? s.alm : {}), config: xrayPin(ws, id) };
        s.knowledge_version = knowledgeVersion ?? s.knowledge_version;
        s.plugin_version = pluginVersion();
        if (budget) s.budget = budget;
        if (!keepCode(s.session_code)) s.session_code = code;
        if (prev !== id) resetStale(s);
      });
    }
    const code = keepCode(target?.parsed?.session_code) ?? nextSessionCode(ws, id);
    return saveSession(file, { ...newSession({ sid, customer: id, knowledgeVersion, budget: budget ?? undefined }), session_code: code, alm: { config: xrayPin(ws, id) } });
  });
  writePointer(ws, sid, id, { budget: session.budget });
  writeCurrentSession(ws, sid);
  // Successo solo se il risultato passa il predicato che useranno gli hook (F1).
  try { loadSession(ws, sid); } catch (err) { throw new CliError(2, `riparazione non riuscita: ${err.message}`); }
  const backups = [pointerBackup, sessionBackup].filter(Boolean);
  appendAudit(ws, { session: sid, customer: id, scope: session.scope, kind: "session", actor, payload: { action: "use-customer", from: prev, to: id, created: !!create, repaired: backups.length ? { pointer: !!pointerBackup, session: !!sessionBackup } : null, ...(reset.length ? { reset } : {}) } });
  const note = reset.length ? `ritorno sul cliente (${prev ?? "—"} → ${id}): azzerati ${reset.join(", ")} della sessione precedente su ${id}; ${reset.includes("env_verification") ? `riverifica l'ambiente ${session.env?.id ?? ""} con env-check, ` : ""}${reset.includes("mode_esplorazione") ? "per esplorare serve di nuovo la frase dell'utente, " : ""}${reset.includes("cross_read") ? "la lettura trasversale si concede di nuovo prima del dispatch, " : ""}il browser va riportato su un host dichiarato con una navigate`.replace(/, il browser/, " e il browser") : null;
  return { session, previous: prev, ...(backups.length ? { backups } : {}), ...(reset.length ? { reset, note } : {}) };
}

function useScope(ws, sid, raw, { actor }) {
  const S = String(raw ?? "").toUpperCase();
  if (!SCOPES.includes(S)) throw new CliError(1, `scope non valido: ${raw} (${SCOPES.join(" · ")})`);
  const { session: before, file } = requireActive(ws, sid);
  if (before.scope !== S) refuseOpenTasks(openTasks(ws, before.customer, sid, before), "scope");
  const session = updateSession(file, (s) => { s.scope = S; s.allowed_paths = computeAllowedPaths(s.customer, S, { sessionId: sid }); });
  appendAudit(ws, { session: sid, customer: session.customer, scope: S, kind: "session", actor, payload: { action: "use-scope", from: before.scope, to: S } });
  return { session };
}

async function useMode(ws, sid, raw, { actor }) {
  const m = MODE_ALIASES[String(raw ?? "").toLowerCase()] ?? String(raw ?? "").toLowerCase();
  if (!MODES.includes(m)) throw new CliError(1, `modalità non valida: ${raw} (${MODES.join(" · ")})`);
  const { session: before, file } = requireActive(ws, sid);
  // K5 giro 2 (N2): l'esplorazione senza piano la apre solo l'utente, con la frase
  // ESPLORA SANDBOX registrata da approval-capture (monouso, solo in sandbox).
  let approval = null;
  if (m === "esplorazione") {
    // soluzione B (30/09/2026): anche in pre-produzione, con ESPLORA PREPROD; esplorazione libera (26/10/2026): stesse regole
    // in sandbox e pre-produzione, con o senza COMPLETA (config-scope, fullExploreRefusal)
    if (!["sandbox", "preprod"].includes(before.env?.type)) throw new CliError(3, `la modalità esplorazione vale solo in sandbox o in pre-produzione (ambiente ${before.env ? `${before.env.id}: ${before.env.type}` : "non dichiarato"})`);
    const { consumeExplore, approvalsFile, EXPLORE_PHRASES, EXPLORE_WINDOW_MS } = await import("./approvals.mjs");
    const phrase = EXPLORE_PHRASES[before.env.type];
    const tok = consumeExplore(approvalsFile(ws, before.customer, sid), before.env.id, { envType: before.env.type });
    if (!tok) throw new CliError(3, `la modalità esplorazione la sceglie l'utente: serve la sua frase \`${phrase}\` o \`${phrase} COMPLETA\` (vale l'ultima detta) negli ultimi ${EXPLORE_WINDOW_MS / 60000} minuti (vale per un solo cambio di modalità)`);
    approval = tok.hash;
  }
  const session = updateSession(file, (s) => { s.mode = m; s.mode_approval = approval; });
  appendAudit(ws, { session: sid, customer: session.customer, scope: session.scope, kind: "session", actor, payload: { action: "use-mode", from: before.mode, to: m, ...(approval ? { approval } : {}) } });
  return { session };
}

function useBudget(ws, sid, raw, { actor }) {
  const n = parseBudget(raw);
  const { pointer, session: before, file } = requireActive(ws, sid);
  const session = updateSession(file, (s) => { s.budget.tokens = n; });
  writePointer(ws, sid, session.customer, { budget: pointer?.budget && pointer.budget.used > session.budget.used ? { ...session.budget, used: pointer.budget.used } : session.budget });
  appendAudit(ws, { session: sid, customer: session.customer, scope: session.scope, kind: "budget", actor, payload: { action: "use-budget", from: before.budget.tokens, to: n, used: before.budget.used } });
  return { session };
}

// Chiusura manuale dei sotto-compiti rimasti aperti (fix round 2 F4): un
// dispatch che non arriverà mai a SubagentStop. Solo sessione principale
// (i sub-agenti sono negati da guard-budget su ogni `session.mjs use`); in audit.
function useCloseStale(ws, sid, { actor }) {
  const { session: before, file } = requireActive(ws, sid);
  const invs = readJsonl(invocationsFile(ws, before.customer, sid));
  let closed = [];
  const session = updateSession(file, (s) => { closed = closeOpen(invs, s.ledger.invocations); });
  appendAudit(ws, { session: sid, customer: session.customer, scope: session.scope, kind: "session", actor, payload: { action: "close-stale", closed } });
  return { session, closed };
}

// WP10b (ruling del controller 2, §44.2 "percorsi speciali in session.json", §46.1, R4): lettura trasversale per
// process-mapper (tutti gli scope del cliente attivo + prodotto) e weekly-digest (kb di tutti i clienti + prodotto),
// sempre in sola lettura e mai analysis/. La scrive la sessione principale (skill agent-manager) PRIMA del dispatch
// e la toglie DOPO il ritorno; i sub-agenti non invocano session.mjs (guard-budget). Non tocca allowed_paths: la
// cella degli altri agenti resta quella dello scope. Scade da sola dopo CROSS_READ_TTL_MS (il limite massimo di
// durata di un dispatch, LIMITI DISPATCH ≤ 480 minuti) se il manager dimentica --restore.
export const CROSS_READ_TTL_MS = 8 * 60 * 60 * 1000;
export function crossReadGrant(agent, customer) {
  const C = customer;
  if (agent === "process-mapper") return ["product/kb/scopes/**", "product/kb/handoffs/**", `customers/${C}/kb/scopes/**`, `customers/${C}/kb/handoffs/**`];
  if (agent === "weekly-digest") return ["product/kb/scopes/**", "product/kb/handoffs/**", "customers/*/kb/scopes/**", "customers/*/kb/handoffs/**"];
  return null;
}
function usePaths(ws, sid, { agent, grant, restore }, { actor }) {
  if (typeof agent !== "string" || !crossReadGrant(agent, "X")) throw new CliError(1, "use paths: --agent process-mapper | weekly-digest (gli unici con lettura trasversale, §44.2)");
  if (!!grant === !!restore) throw new CliError(1, "use paths: serve esattamente uno fra --grant e --restore");
  const { session: before, file } = requireActive(ws, sid);
  const now = new Date();
  const entry = grant ? { mode: "read", allowed_paths: crossReadGrant(agent, before.customer), granted_at: now.toISOString(), expires_at: new Date(+now + CROSS_READ_TTL_MS).toISOString(), granted_by: actor } : null;
  const session = updateSession(file, (s) => {
    const cr = { ...(s.cross_read && typeof s.cross_read === "object" ? s.cross_read : {}) };
    if (entry) cr[agent] = entry; else delete cr[agent];
    if (Object.keys(cr).length) s.cross_read = cr; else delete s.cross_read;
  });
  appendAudit(ws, { session: sid, customer: session.customer, scope: session.scope, kind: "session", actor, payload: { action: grant ? "cross-read-grant" : "cross-read-restore", agent, ...(entry ? { allowed_paths: entry.allowed_paths, expires_at: entry.expires_at } : { had_grant: !!before.cross_read?.[agent] }) } });
  return { session, cross_read: session.cross_read ?? null };
}

// Dichiarazione dell'ambiente (§51.2): copia in session.env la voce di
// environments.yaml (validata: RF2 e le altre regole di prod ⇒ exit 3) con
// l'hash del file; verified:false finché env-check non verifica l'impronta.
// Dichiarare (anche di nuovo lo stesso) ambiente azzera la verifica e l'URL
// corrente del browser. K5.6: allega il perimetro di remediation-scope.yaml.
async function useEnv(ws, sid, raw, { actor }) {
  const id = String(raw ?? "").trim();
  if (!id) throw new CliError(1, "ambiente mancante: use env <id>");
  const { session: before, file } = requireActive(ws, sid);
  const { loadEnvironmentsFile, environmentsFile, normalizeEnvironment, loadRemediationScope, EnvFileError } = await import("../kb/validate-env.mjs");
  let envs;
  let remediation;
  try {
    envs = loadEnvironmentsFile(environmentsFile(ws, before.customer));
    remediation = loadRemediationScope ? loadRemediationScope(ws, before.customer) : { doc: null, sha256: null };
  } catch (err) {
    if (err instanceof EnvFileError) throw new CliError(err.code, err.message, err.extra);
    throw err;
  }
  const decl = envs.doc.environments.find((e) => e.id === id);
  if (!decl) throw new CliError(1, `ambiente inesistente: ${id} (${envs.doc.environments.map((e) => e.id).join(", ")})`);
  const n = normalizeEnvironment(decl);
  // 18/11/2026 (ciclo di bug fixing): `label` è facoltativo in environments.yaml ma, se c'è, stringa in session.json:
  // `label: null` faceva fallire la validazione (errore di sistema, exit 2) su ogni ambiente senza etichetta
  const env = {
    id: n.id, type: n.type, ...(typeof n.label === "string" ? { label: n.label } : {}), base_url: n.base_url, allowed_hosts: n.allowed_hosts, policy: n.policy,
    source_sha256: envs.sha256, remediation: remediation.doc, remediation_sha256: remediation.sha256,
    declared_at: new Date().toISOString(), verified: false, verified_at: null, signals: {},
    // 11/12/2026 (revisione di sicurezza del punto 8): istantanea degli host riservati (altre voci, produzione per prima, e
    // impronta delle voci di produzione) in session.json, che i guard proteggono: environments.yaml è scrivibile dagli agenti
    // e togliere una voce non deve liberarne gli host (hooks/lib/reserved-hosts.mjs); unita a quella già in sessione
    reserved: reservedSnapshot(envs.doc, id, before.env?.reserved),
  };
  // 18/11/2026 (ciclo di bug fixing): la frase ESPLORA vale per l'ambiente in cui l'ha scritta l'utente. Cambiando ambiente
  // la modalità esplorazione restava in session.json e i guard negavano ogni azione chiedendo «ESPLORA SANDBOX» anche in
  // produzione: si torna a nrt e il risultato lo dice (nel nuovo ambiente serve di nuovo la frase).
  const exploreReset = before.mode === "esplorazione" && before.env?.id !== id;
  const session = updateSession(file, (s) => { s.env = env; s.browser = { ...(s.browser ?? {}), current_url: null }; if (exploreReset) { s.mode = "nrt"; s.mode_approval = null; } });
  appendAudit(ws, { session: sid, customer: session.customer, scope: session.scope, kind: "session", actor, payload: { action: "use-env", from: before.env?.id ?? null, to: id, type: n.type, source_sha256: envs.sha256, ...(exploreReset ? { mode_reset: { from: "esplorazione", to: "nrt" } } : {}) } });
  return { session, ...(exploreReset ? { note: `modalità esplorazione chiusa con il cambio di ambiente (${before.env?.id ?? "—"} → ${id}): ora nrt; per esplorare ${id} servono di nuovo la frase dell'utente e use mode esplorazione` } : {}) };
}

const HELP = `uso: node scripts/admin/session.mjs <azione> [opzioni]

Azioni (§56.2):
  use customer <ID> [--new]   attiva un cliente (4 caratteri A-Z0-9); --new crea la
                              struttura §8.2, config/, knowledge.db e .gitignore.
                              Rifiuta il cambio se il cliente precedente ha
                              compensazioni pendenti (exit 3, le elenca).
  use scope <ID>              cella attiva (${SCOPES.join(" ")}); ricalcola allowed_paths
  use mode <m>                nrt | config | ops | diag | esplorazione (sandbox o
                              pre-produzione, dopo la frase ESPLORA SANDBOX|PREPROD
                              dell'utente: clic, valori di prova, salvataggi e invii
                              senza piano, in audit; mai cancellazioni, upload, script)
  use env <id>                ambiente dichiarato da customers/<C>/config/environments.yaml
                              (§51.2): verified:false finché env-check non lo verifica;
                              cambiarlo azzera la verifica. RF2 & c. ⇒ exit 3
  use budget <n>              budget di sessione in token (es. 200000 o 200k); in audit
  use close-stale             chiude a mano i sotto-compiti rimasti aperti (dispatch
                              mai arrivati a SubagentStop); in audit. Senza, un
                              dispatch aperto scade dopo ${OPEN_TTL_MS / 3600000} h (o dopo il limite di dispatch confermato, se più lungo).
  use paths --agent <tipo> --grant | --restore
                              solo sessione principale (skill agent-manager, in audit): lettura
                              trasversale per process-mapper (tutti gli scope del cliente attivo e
                              del prodotto) o weekly-digest (kb di tutti i clienti e del prodotto),
                              sola lettura, mai analysis/; --grant prima del dispatch, --restore
                              dopo il ritorno (scade comunque dopo ${CROSS_READ_TTL_MS / 3600000} h)
  show | use show             stato corrente

Opzioni: --session <id> (default: $JVC_SESSION_ID, poi .jvc/current-session)
         --workspace <dir> (default: $JVC_WORKSPACE, poi $CLAUDE_PROJECT_DIR, poi la cartella corrente)
         --json --help

Exit code: 0 ok · 1 errore utente · 2 errore di sistema · 3 violazione di policy.`;

// N4 (verifica del 27/10/2026): `use show` dà il workspace ASSOLUTO (percorso reale: niente giunzioni né nomi 8.3) e la
// cartella snapshots/ della sessione, dove take_snapshot di Chrome DevTools scrive il file (filePath assoluto) che il plugin
// legge come lettura completa; la mappa della pagina (megabyte su una pagina pesante) compare solo riassunta.
function realWs(ws) { try { return realpathSync.native(ws); } catch { return ws; } }
function showSession(session) {
  const snap = session?.browser?.snapshot;
  if (!snap || typeof snap !== "object" || Array.isArray(snap)) return session;
  const { refs, names, unverified, ...rest } = snap;
  const count = (o) => (o && typeof o === "object" ? Object.keys(o).length : 0);
  return { ...session, browser: { ...session.browser, snapshot: { ...rest, refs_count: count(refs), names_count: count(names), ...(Array.isArray(unverified) ? { unverified_count: unverified.length } : {}) } } };
}

function summary(session) {
  if (!session) return "nessun cliente attivo";
  return `cliente ${session.customer}${session.session_code ? ` · sessione ${session.session_code}` : ""} · ambiente ${session.env ? `${session.env.id} (${session.env.type}${session.env.verified ? ", verificato" : ", non verificato"})` : "—"} · scope ${session.scope ?? "—"} · modalità ${session.mode} · budget ${session.budget.used}/${session.budget.tokens}`;
}

export async function run(argv, env = process.env) {
  const { opts, positional } = parseArgs(argv, { flags: ["new", "grant", "restore"] });
  const asJson = !!opts.json;
  if (opts.help || positional.length === 0) { console.log(HELP); return positional.length === 0 && !opts.help ? 1 : 0; }
  // Come gli hook (workspaceRoot): JVC_WORKSPACE > CLAUDE_PROJECT_DIR > cwd (#15).
  const ws = resolve(opts.workspace || env.JVC_WORKSPACE || env.CLAUDE_PROJECT_DIR || process.cwd());
  const actor = actorOf(env);
  try {
    const sid = resolveSessionId({ workspace: ws, arg: opts.session, env });
    if (!sid) throw new CliError(1, "nessuna sessione risolvibile: passa --session <id> o avvia la sessione nel workspace (SessionStart scrive .jvc/current-session)");
    const [action, what, value] = positional;
    let result;
    // `use show`: commands/use.md antepone sempre `use` agli argomenti (#10).
    if (action === "show" || (action === "use" && what === "show")) {
      const { pointer, session } = loadOrExplain(ws, sid);
      // 18/11/2026 (ciclo di bug fixing): senza cliente attivo `show` dava «errore di sistema: Cannot read properties of null»
      // (exit 2); è lo stato normale di una sessione appena aperta: exit 0 con l'indicazione di cosa fare
      if (!session) {
        result = { session_id: sid, pointer, session: null, autonomy: null, workspace: realWs(ws),
          hint: pointer?.customer ? `session.json assente per il cliente ${pointer.customer}: riesegui \`use customer ${pointer.customer}\`` : "nessun cliente attivo: `use customer <ID>` (aggiungi --new per crearlo)" };
        if (asJson) console.log(JSON.stringify({ ok: true, ...result }));
        else console.log(`${result.hint}\nworkspace ${result.workspace}`);
        return 0;
      }
      const { autonomyLevel } = await import("../../hooks/lib/autonomy.mjs");
      const { readApprovals, approvalsFile } = await import("./approvals.mjs");
      const reg = readApprovals(approvalsFile(ws, session.customer, sid));
      const autonomy = autonomyLevel({ ws, customer: session.customer, records: reg.ok ? reg.records : [], envType: session.env?.type ?? "sandbox" });
      const workspace = realWs(ws);
      result = { session_id: sid, pointer, session: showSession(session), autonomy, workspace,
        ...(session?.customer ? { snapshots_dir: join(workspace, "customers", session.customer, ".sessions", sid, "snapshots") } : {}) };
    } else if (action === "use" && what === "customer") result = await useCustomer(ws, sid, value, { create: !!opts.new, actor });
    else if (action === "use" && what === "scope") result = useScope(ws, sid, value, { actor });
    else if (action === "use" && what === "mode") result = await useMode(ws, sid, value, { actor });
    else if (action === "use" && what === "budget") result = useBudget(ws, sid, value, { actor });
    else if (action === "use" && what === "env") result = await useEnv(ws, sid, value, { actor });
    else if (action === "use" && what === "close-stale") result = useCloseStale(ws, sid, { actor });
    else if (action === "use" && what === "paths") result = usePaths(ws, sid, { agent: opts.agent, grant: !!opts.grant, restore: !!opts.restore }, { actor });
    else throw new CliError(1, `azione sconosciuta: ${positional.join(" ")} (use customer <ID> [--new] · use env <id> · use scope <ID> · use mode <m> · use budget <n> · use close-stale · use paths · show; --help)`);
    if (asJson) console.log(JSON.stringify({ ok: true, ...result }));
    else console.log(summary(result.session) + (result.note ? `\n${result.note}` : "") + (result.snapshots_dir ? `\nworkspace ${result.workspace}\ncartella degli snapshot su file (Chrome DevTools, filePath assoluto): ${result.snapshots_dir}` : ""));
    return 0;
  } catch (err) {
    if (err instanceof CliError) return fail(asJson, err.code, err.message, err.extra);
    return fail(asJson, 2, `errore di sistema: ${err?.message ?? err}`);
  }
}

if (isMain(import.meta.url)) {
  run(process.argv.slice(2)).then((code) => process.exit(code), (err) => { console.error(err); process.exit(2); });
}
