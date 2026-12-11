// Dove sono le cose: radice del workspace (il repository di conoscenza),
// radice del plugin, puntatore di sessione e session.json. Gli hook leggono
// un solo file di stato (§49.2): niente DB, niente moduli pesanti.
import { existsSync, readFileSync, mkdirSync, realpathSync, statSync, openSync, fstatSync, closeSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic, atomicWriteCount } from "./fsx.mjs";
import { parseSessionText } from "./session-state.mjs";

export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const CUSTOMER_RE = /^[A-Z0-9]{4}$/;

export const isSafeSessionId = (s) => typeof s === "string" && SESSION_ID_RE.test(s) && !s.includes("..");

// JVC_WORKSPACE (override esplicito) > CLAUDE_PROJECT_DIR (radice del progetto,
// stabile anche se la shell cambia cartella) > cwd dell'hook > cwd del processo.
// K5 giro 2: JVC_WORKSPACE non può spegnere i guard puntando a una cartella senza
// marcatori JVC (o alla radice del plugin) quando CLAUDE_PROJECT_DIR è un
// workspace JVC: in quel caso vale il progetto (le impostazioni di progetto che
// potrebbero impostare JVC_WORKSPACE sono comunque protette da guard-scope).
export function workspaceRoot(input = {}, env = process.env) {
  const explicit = env.JVC_WORKSPACE ? resolve(env.JVC_WORKSPACE) : null;
  const project = env.CLAUDE_PROJECT_DIR ? resolve(env.CLAUDE_PROJECT_DIR) : null;
  if (explicit && project && explicit !== project && !isJvcWorkspace(explicit, env) && isJvcWorkspace(project, env)) return project;
  return resolve(explicit || project || input.cwd || process.cwd());
}

export function pluginRoot(env = process.env) {
  return resolve(env.CLAUDE_PLUGIN_ROOT || join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
}

// Un workspace è "JVC" se contiene almeno una delle cartelle del plugin: fuori
// da un workspace JVC gli hook non esprimono opinioni (il plugin può essere
// abilitato a livello utente e non deve interferire con altri progetti).
//
// Il repository del plugin stesso non è un workspace (giro di correzione 1, I6):
// contiene product/kb/actions, ma i guard non devono attivarsi mentre si sviluppa
// il plugin con il plugin abilitato. Il confronto è fra realpath della radice e
// realpath di CLAUDE_PLUGIN_ROOT (impostato dall'host, non dal modello),
// case-insensitive su Windows. Niente marcatori su file: un file piantato dal
// modello in un workspace vero diventerebbe l'interruttore di tutti i guard.
// 11/12/2026 (punti aperti, punto 5): il realpath riuscito resta in memoria per il
// processo (ogni guard lo ricalcolava due volte, ~1 ms per chiamata); un errore no.
const realMemo = new Map();
const canon = (p) => {
  let r = realMemo.get(p);
  if (r === undefined) {
    try { r = realpathSync.native(p); realMemo.set(p, r); } catch { r = resolve(p); }
  }
  r = r.replace(/[\\/]+$/, "");
  return process.platform === "win32" ? r.replace(/\//g, "\\").toLowerCase() : r;
};
export const isPluginRoot = (ws, env = process.env) => canon(ws) === canon(pluginRoot(env));
export function isJvcWorkspace(ws, env = process.env) {
  if (isPluginRoot(ws, env)) return false;
  return existsSync(join(ws, ".jvc")) || existsSync(join(ws, "customers")) || existsSync(join(ws, "product"));
}

export const pointerFile = (ws, sid) => join(ws, ".jvc", "sessions", `${sid}.json`);
export const currentSessionFile = (ws) => join(ws, ".jvc", "current-session");
export const sessionDir = (ws, customer, sid) => join(ws, "customers", customer, ".sessions", sid);
export const sessionFile = (ws, customer, sid) => join(sessionDir(ws, customer, sid), "session.json");
export const sessionRelPath = (customer, sid) => `customers/${customer}/.sessions/${sid}/session.json`;
export const invocationsFile = (ws, customer, sid) => join(sessionDir(ws, customer, sid), "invocations.jsonl");
// Senza cliente il riassunto di compattazione vive accanto al puntatore.
export const compactSummaryFile = (ws, customer, sid) => (customer ? join(sessionDir(ws, customer, sid), "compact-summary.md") : join(ws, ".jvc", "sessions", `${sid}.compact-summary.md`));

// 11/12/2026 (punti aperti, punto 5): memoria per processo del testo dei file di
// stato (puntatore, session.json). Ogni guard chiama loadHookState e un processo
// hook rileggeva session.json 5–7 volte. Si riusa il testo solo se: la firma
// (mtime, ctime, dimensione, inode, presa dal descrittore della lettura) è la
// stessa; il processo non ha scritto con writeFileAtomic dopo la lettura; il file
// era stato modificato almeno RACY_MS prima della lettura (una scrittura sul posto
// entro la granularità della data, fino ai 2 s di FAT, potrebbe lasciare la stessa
// firma). Si memorizza il testo, non l'oggetto: ogni chiamata fa il proprio
// JSON.parse e la propria validazione, quindi oggetti nuovi ed esiti identici.
// Errori mai in memoria: assente ⇒ null, altri errori risalgono come prima.
const RACY_MS = 2000;
const stateMemo = new Map();
const sigOf = (st) => `${st.mtimeMs}|${st.ctimeMs}|${st.size}|${st.ino}`;
function readStateText(file) {
  const m = stateMemo.get(file);
  if (m?.trusted && m.gen === atomicWriteCount()) {
    let st;
    try { st = statSync(file); } catch (err) { if (err.code === "ENOENT") { stateMemo.delete(file); return null; } throw err; }
    if (sigOf(st) === m.sig) return m.text;
  }
  const gen = atomicWriteCount();
  const readAt = Date.now();
  let fd;
  try { fd = openSync(file, "r"); } catch (err) { stateMemo.delete(file); if (err.code === "ENOENT") return null; throw err; }
  try {
    const st = fstatSync(fd);
    const text = readFileSync(fd, "utf8");
    stateMemo.set(file, { sig: sigOf(st), gen, trusted: st.mtimeMs < readAt - RACY_MS, text });
    return text;
  } catch (err) { stateMemo.delete(file); throw err; } finally { closeSync(fd); }
}

export function readCurrentSession(ws) {
  try {
    const s = readFileSync(currentSessionFile(ws), "utf8").trim();
    return isSafeSessionId(s) ? s : null;
  } catch { return null; }
}

// Il puntatore corrotto è un errore (i guard lo trasformano in deny); il
// puntatore assente è "nessun cliente".
export function readPointer(ws, sid) {
  if (!isSafeSessionId(sid)) return null;
  const text = readStateText(pointerFile(ws, sid));
  if (text === null) return null;
  const p = JSON.parse(text);
  if (p.customer != null && !CUSTOMER_RE.test(p.customer)) throw new Error(`puntatore di sessione con cliente non valido: ${p.customer}`);
  return p;
}

// `extra`: campi aggiuntivi (es. `budget`, il massimo visto per la sessione,
// che sopravvive ai cambi di cliente — fix round 1 #9).
export function writePointer(ws, sid, customer, extra = {}) {
  mkdirSync(join(ws, ".jvc", "sessions"), { recursive: true });
  const ptr = { session_id: sid, customer: customer ?? null, path: customer ? sessionRelPath(customer, sid) : null, ...extra, updated_at: new Date().toISOString() };
  writeFileAtomic(pointerFile(ws, sid), JSON.stringify(ptr, null, 2) + "\n");
  return ptr;
}

export function writeCurrentSession(ws, sid) {
  mkdirSync(join(ws, ".jvc"), { recursive: true });
  writeFileAtomic(currentSessionFile(ws), sid + "\n");
}

// Stato letto da un hook: session_id dall'input (o current-session), cliente
// dal puntatore, session.json calcolato (mai dal campo `path` del puntatore).
export function loadHookState(input = {}, env = process.env) {
  const ws = workspaceRoot(input, env);
  const jvc = isJvcWorkspace(ws, env);
  const sid = isSafeSessionId(input.session_id) ? input.session_id : readCurrentSession(ws);
  const state = { ws, jvc, sid, pointer: null, customer: null, session: null, sessionFile: null };
  if (!jvc || !sid) return state;
  state.pointer = readPointer(ws, sid);
  const customer = state.pointer?.customer ?? null;
  if (!customer) return state;
  state.customer = customer;
  state.sessionFile = sessionFile(ws, customer, sid);
  const text = readStateText(state.sessionFile);
  // Predicato condiviso con la CLI (F1): JSON + schema + coerenza col puntatore.
  if (text != null) state.session = parseSessionText(text, { customer, sid });
  return state;
}

// Il nome base di un agent_type: i sub-agenti di plugin possono arrivare come
// "jaggaer-virtual-consultant:scope-expert".
export const baseAgentType = (t) => (typeof t === "string" && t ? t.slice(t.lastIndexOf(":") + 1) : null);

// WP10b giro 1 (minore 3): il tipo di agente solo se è del plugin — senza prefisso o con il prefisso
// "jaggaer-virtual-consultant:" —, altrimenti null. Per i permessi che allargano la lettura (session.cross_read):
// un agente omonimo di un altro plugin non li eredita.
export const PLUGIN_NAME = "jaggaer-virtual-consultant";
export function pluginAgentType(t) {
  if (typeof t !== "string" || !t) return null;
  const i = t.lastIndexOf(":");
  if (i < 0) return t;
  return t.slice(0, i) === PLUGIN_NAME ? t.slice(i + 1) : null;
}
