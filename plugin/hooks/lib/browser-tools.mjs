// Classificazione degli strumenti MCP del browser (K5, §44.4, §51–§52): una sola
// tabella condivisa da guard-environment, guard-production e guard-config-scope.
// Famiglie: Chrome DevTools MCP, Claude browser / Claude in Chrome, Playwright MCP
// (anche come server del plugin, mcp__plugin_jaggaer-virtual-consultant_<server>__…).
//
// classify(tool, input) → { tool, family, op, kind, url?, history?, switches?,
// outputs?, emulation?, target?, text?, submits, actions?, unknownKeys? }.
// kind: navigate · read · input · click · upload · script · dialog · other.
//
// Giro di correzione 1 (revisione WP06):
//  - ogni operazione ha un'ALLOW-LIST delle chiavi di input: una chiave non
//    prevista ⇒ `other` (i server dichiarano additionalProperties: true e ogni
//    nuova versione aggiunge parametri, come initScript);
//  - navigate_page: type solo "url" | "back" | "forward" | "reload" (o assente con
//    url); initScript non vuoto ⇒ `script`;
//  - browser_run_code_unsafe ⇒ `other` (RCE nel processo del server, ADR-97);
//  - cambi di scheda/pagina/browser ⇒ `switches: true` (l'URL corrente diventa ignoto);
//  - emulate con userAgent/extraHttpHeaders/networkConditions ⇒ `input` con emulation;
//  - parametri che scrivono file (filePath, filename, outputDirPath…) ⇒ `outputs`
//    (anche per le operazioni non classificate di DevTools e Playwright); per Chrome
//    DevTools anche `writes`, i file che il server scrive davvero (estensione imposta).
// Uno strumento "da browser" non riconosciuto è `other`, che i guard negano.
// La semantica dei matcher di Claude Code non è verificata: ogni guard ricontrolla
// tool_name con isBrowserTool. Solo moduli built-in: è sul percorso caldo.
import { domainToASCII } from "node:url";
import { join } from "node:path";

// Per hooks.json: server MCP "da browser" (guard-production, guard-config-scope).
export const BROWSER_MATCHER = "mcp__.*([Cc]hrome|[Bb]rowser|[Pp]laywright|[Pp]uppeteer|[Ss]elenium|[Dd]ev[Tt]ools).*";
const BROWSER_LOOKING = new RegExp(`^${BROWSER_MATCHER}$`);
const DEVTOOLS = /^(mcp__.*chrome-devtools.*)__([A-Za-z0-9_]+)$/i;
const CLAUDE = /^(mcp__(?:.*_)?(?:Claude_Browser|claude-in-chrome|claude-browser))__([A-Za-z0-9_]+)$/i;
const PLAYWRIGHT = /^(mcp__.*playwright.*)__([A-Za-z0-9_]+)$/i;

export const KIND_RANK = { read: 0, navigate: 1, click: 2, input: 3, dialog: 4, upload: 5, script: 6, other: 7 };
export const isBrowserTool = (name) => typeof name === "string" && (BROWSER_LOOKING.test(name) || DEVTOOLS.test(name) || CLAUDE.test(name) || PLAYWRIGHT.test(name));
// Server di uno strumento MCP: mcp__<server>__<tool> → <server> (o null).
export const mcpServer = (name) => (typeof name === "string" ? /^mcp__(.+?)__[^_]/.exec(name)?.[1] ?? null : null);

// Host come lo confrontano i guard: minuscolo, IDN in punycode, senza punto finale, porta conservata.
export function normalizeHost(h) {
  const s = String(h ?? "").trim().replace(/\.$/, "");
  const m = /^(.*?)(:\d{1,5})?$/.exec(s);
  const ascii = domainToASCII(m[1].toLowerCase().replace(/\.$/, ""));
  return ascii ? `${ascii}${m[2] ?? ""}` : "";
}

const ENTER = /(^|[+\s])(enter|return|kp_enter|numpadenter)$/i;
const str = (v) => (typeof v === "string" ? v : null);
const nonEmpty = (v) => v !== undefined && v !== null && v !== "" && !(typeof v === "object" && Object.keys(v).length === 0);
const targetOf = (ti) => {
  const t = {};
  for (const k of ["uid", "ref", "selector", "element"]) if (typeof ti[k] === "string" || typeof ti[k] === "number") t[k] = ti[k];
  return Object.keys(t).length ? t : undefined;
};
// WP07 giro 1 (I2): pageId solo intero (il server ignora gli altri e ricade sulla pagina selezionata).
const tabOf = (ti) => (ti.tabId ?? (Number.isInteger(ti.pageId) ? ti.pageId : null));
// percorsi di un caricamento: sempre un array di stringhe (un valore non-array o assente ⇒ [], che il guard nega)
const filesOf = (v) => (Array.isArray(v) ? v.map((x) => String(x ?? "")) : []);
const valuesText = (arr, key = "value") => (Array.isArray(arr) ? arr.map((x) => (x && typeof x === "object" ? String(x[key] ?? "") : "")).join("\n") : null);
const outputsOf = (ti, keys) => keys.map((k) => ti[k]).filter((v) => v !== undefined);
const R = (extra = {}) => ({ kind: "read", ...extra });

// 11/12/2026 (punti aperti, punto 1): parametri con cui i server di Chrome DevTools e di Playwright scrivono un file. Si
// raccolgono anche in una chiamata NON classificata di queste famiglie (operazione ignota o chiavi fuori dall'allow-list), che
// il profilo esplorazione consente: prima una chiave in più toglieva `outputs` e il percorso non si controllava affatto.
// Il browser di Claude non scrive file su disco con questi nomi (file_upload/upload_image leggono): resta escluso.
export const OUTPUT_KEYS = Object.freeze(["filePath", "filename", "requestFilePath", "responseFilePath", "outputDirPath"]);
const WRITING_FAMILIES = new Set(["chrome-devtools", "playwright"]);
const genericOutputs = (family, ti) => {
  if (!WRITING_FAMILIES.has(family)) return {};
  const o = outputsOf(ti, OUTPUT_KEYS);
  return o.length ? { outputs: o } : {};
};

// File che chrome-devtools-mcp scrive DAVVERO per un parametro di output (verificato sul codice della 1.9.0 fissata in .mcp.json,
// McpContext.ensureExtension: l'estensione del percorso chiesto è SOSTITUITA da quella del formato): take_snapshot .txt;
// take_screenshot .png/.jpeg/.webp secondo `format`; take_heapsnapshot .heapsnapshot; trace .gz se il nome finisce in .gz,
// altrimenti .json; corpi di rete .network-request/.network-response; lighthouse <cartella>/report.json e report.html;
// screencast_start .webm/.mp4 (minuscolo), .mp4 senza estensione, altra estensione ⇒ il server rifiuta (nessun file).
// Il guard valuta anche questi percorsi: una trace "…/session.txt" scriverebbe "…/session.json".
const extOf = (p) => { const b = String(p).split(/[\\/]/).pop(); const i = b.lastIndexOf("."); return i > 0 ? b.slice(i) : ""; };
export const withExt = (p, ext) => `${String(p).slice(0, String(p).length - extOf(p).length)}${ext}`;
const traceExt = (_ti, p) => (p.endsWith(".gz") ? ".gz" : ".json");
export const DEVTOOLS_WRITES = Object.freeze({
  take_snapshot: { filePath: () => ".txt" },
  take_screenshot: { filePath: (ti) => (ti.format === "jpeg" ? ".jpeg" : ti.format === "webp" ? ".webp" : ".png") },
  take_heapsnapshot: { filePath: () => ".heapsnapshot" },
  performance_start_trace: { filePath: traceExt },
  performance_stop_trace: { filePath: traceExt },
  get_network_request: { requestFilePath: () => ".network-request", responseFilePath: () => ".network-response" },
  lighthouse_audit: { outputDirPath: () => ["report.json", "report.html"] },
  screencast_start: { filePath: (_ti, p) => { const e = extOf(p).toLowerCase(); return e === ".webm" || e === ".mp4" ? e : e === "" ? ".mp4" : null; } },
});
// Percorso che il server scrive per `key` (stringa | stringhe per una cartella | null se il server rifiuta o il valore non è testo).
export function devtoolsWritePath(op, key, ti) {
  const fn = Object.hasOwn(DEVTOOLS_WRITES, op) && Object.hasOwn(DEVTOOLS_WRITES[op], key) ? DEVTOOLS_WRITES[op][key] : null;
  const p = ti?.[key];
  if (!fn || typeof p !== "string" || !p) return null;
  const e = fn(ti, p);
  if (e == null) return null;
  return Array.isArray(e) ? e.map((n) => join(p, n)) : withExt(p, e);
}
function devtoolsWrites(op, ti) {
  if (!Object.hasOwn(DEVTOOLS_WRITES, op)) return [];
  const out = [];
  for (const key of Object.keys(DEVTOOLS_WRITES[op])) {
    const w = devtoolsWritePath(op, key, ti);
    for (const x of Array.isArray(w) ? w : w == null ? [] : [w]) if (x !== ti[key]) out.push(x);
  }
  return out;
}

// ---- Chrome DevTools MCP ----
// K6 (M7): le versioni recenti del server richiedono `pageId` su ogni strumento di pagina (verificato il
// 2026-09-23): è la scheda della chiamata (tabOf), confrontata da guard-environment con quella registrata.
const SNAP = ["includeSnapshot"];
const DEVTOOLS_OPS = {
  navigate_page: { keys: ["type", "url", "timeout", "ignoreCache", "initScript", "handleBeforeUnload", "pageId"], fn: (ti) => {
    if (ti.initScript !== undefined && ti.initScript !== "") return typeof ti.initScript === "string" ? { kind: "script", text: ti.initScript } : { kind: "other" };
    const type = ti.type;
    if (type === undefined) return typeof ti.url === "string" ? { kind: "navigate", url: ti.url } : { kind: "other" };
    if (type === "url") return { kind: "navigate", url: str(ti.url) };   // url mancante ⇒ urlRefusal nega
    if (type === "back" || type === "forward" || type === "reload") return { kind: "navigate", history: true, historyKind: type, url: null };
    return { kind: "other" };
  } },
  new_page: { keys: ["url", "timeout", "background"], fn: (ti) => ({ kind: "navigate", url: str(ti.url), switches: true }) },
  select_page: { keys: ["pageId", "bringToFront"], fn: () => R({ switches: true }) },
  close_page: { keys: ["pageId"], fn: () => R({ switches: true }) },
  list_pages: { keys: [], fn: () => R() },
  click: { keys: ["pageId", "uid", "dblClick", ...SNAP], fn: (ti) => ({ kind: "click", target: targetOf(ti) }) },
  hover: { keys: ["pageId", "uid", ...SNAP], fn: (ti) => R({ target: targetOf(ti) }) },
  drag: { keys: ["pageId", "from_uid", "to_uid", ...SNAP], fn: (ti) => ({ kind: "input", target: targetOf(ti) }) },
  fill: { keys: ["pageId", "uid", "value", ...SNAP], fn: (ti) => ({ kind: "input", target: targetOf(ti), text: str(ti.value) ?? String(ti.value ?? "") }) },
  fill_form: { keys: ["pageId", "elements", ...SNAP], fn: (ti) => ({ kind: "input", text: valuesText(ti.elements) }) },
  type_text: { keys: ["pageId", "text", "submitKey", ...SNAP], fn: (ti) => { const text = str(ti.text) ?? ""; return { kind: "input", text, submits: (typeof ti.submitKey === "string" && ENTER.test(ti.submitKey)) || (ti.submitKey != null && typeof ti.submitKey !== "string") || /[\r\n]/.test(text) }; } },
  press_key: { keys: ["pageId", "key", ...SNAP], fn: (ti) => ({ kind: "input", text: str(ti.key), submits: ENTER.test(str(ti.key) ?? "") }) },
  upload_file: { keys: ["pageId", "uid", "filePath", ...SNAP], fn: (ti) => ({ kind: "upload", target: targetOf(ti), files: [str(ti.filePath)].filter(Boolean) }) },
  handle_dialog: { keys: ["pageId", "action", "promptText"], fn: (ti) => ({ kind: "dialog", submits: ti.action === "accept" }) },
  evaluate_script: { keys: ["pageId", "function", "args"], fn: (ti) => ({ kind: "script", text: str(ti.function) }) },
  take_snapshot: { keys: ["pageId", "verbose", "filePath"], fn: (ti) => R({ outputs: outputsOf(ti, ["filePath"]) }) },
  take_screenshot: { keys: ["pageId", "format", "quality", "uid", "fullPage", "filePath"], fn: (ti) => R({ outputs: outputsOf(ti, ["filePath"]) }) },
  list_console_messages: { keys: ["pageId", "pageSize", "pageIdx", "types", "includePreservedMessages"], fn: () => R() },
  get_console_message: { keys: ["pageId", "msgid"], fn: () => R() },
  list_network_requests: { keys: ["pageId", "pageSize", "pageIdx", "resourceTypes", "includePreservedRequests"], fn: () => R() },
  get_network_request: { keys: ["pageId", "reqid", "requestFilePath", "responseFilePath"], fn: (ti) => R({ outputs: outputsOf(ti, ["requestFilePath", "responseFilePath"]) }) },
  wait_for: { keys: ["pageId", "text", "timeout"], fn: () => R() },
  emulate: { keys: ["pageId", "networkConditions", "cpuThrottlingRate", "geolocation", "userAgent", "colorScheme", "viewport", "extraHttpHeaders"], fn: (ti) =>
    (["userAgent", "extraHttpHeaders", "networkConditions"].some((k) => nonEmpty(ti[k])) ? { kind: "input", emulation: true } : R()) },
  resize_page: { keys: ["pageId", "width", "height"], fn: () => R() },
  performance_start_trace: { keys: ["pageId", "reload", "autoStop", "filePath"], fn: (ti) => (ti.reload === true ? { kind: "navigate", history: true, historyKind: "reload", url: null, outputs: outputsOf(ti, ["filePath"]) } : R({ outputs: outputsOf(ti, ["filePath"]) })) },
  performance_stop_trace: { keys: ["pageId", "filePath"], fn: (ti) => R({ outputs: outputsOf(ti, ["filePath"]) }) },
  performance_analyze_insight: { keys: ["pageId", "insightSetId", "insightName"], fn: () => R() },
  lighthouse_audit: { keys: ["pageId", "mode", "device", "outputDirPath"], fn: (ti) => (ti.mode === "snapshot" ? R({ outputs: outputsOf(ti, ["outputDirPath"]) }) : { kind: "navigate", history: true, historyKind: "reload", url: null, outputs: outputsOf(ti, ["outputDirPath"]) }) },
  take_heapsnapshot: { keys: ["pageId", "filePath"], fn: (ti) => R({ outputs: outputsOf(ti, ["filePath"]) }) },
};

// ---- Claude browser / Claude in Chrome ----
const COMPUTER = {
  left_click: "click", double_click: "click", triple_click: "click", right_click: "click",
  type: "input", key: "input", left_click_drag: "input",
  scroll: "read", screenshot: "read", zoom: "read", hover: "read", wait: "read", scroll_to: "read",
};
const TAB = ["tabId"];
const CLAUDE_OPS = {
  navigate: { keys: ["url", "force", ...TAB], fn: (ti) => {
    const u = str(ti.url);
    if (u && /^(back|forward)$/.test(u.trim())) return { kind: "navigate", history: true, historyKind: u.trim(), url: null };
    return { kind: "navigate", url: u };
  } },
  computer: { keys: ["action", "coordinate", "ref", "text", "duration", "scroll_direction", "scroll_amount", "start_coordinate", "region", "scale", "modifiers", "repeat", ...TAB], fn: (ti) => {
    const kind = typeof ti.action === "string" && Object.hasOwn(COMPUTER, ti.action) ? COMPUTER[ti.action] : null;   // giro 2 (N3): mai membri di Object.prototype
    if (!kind) return { kind: "other", action: ti.action ?? null };
    const text = str(ti.text);
    const submits = ti.action === "type" ? /[\r\n]/.test(text ?? "") : ti.action === "key" ? ENTER.test((text ?? "").trim()) || /(^|\s)(enter|return)(\s|$)/i.test(text ?? "") : false;
    return { kind, target: targetOf(ti), action: ti.action, ...(text != null ? { text } : {}), submits };
  } },
  form_input: { keys: ["ref", "value", ...TAB], fn: (ti) => ({ kind: "input", target: targetOf(ti), text: ti.value == null ? null : String(ti.value) }) },
  find: { keys: ["query", ...TAB], fn: () => R() },
  read_page: { keys: ["filter", "depth", "ref_id", "max_chars", ...TAB], fn: () => R() },
  get_page_text: { keys: ["max_chars", ...TAB], fn: () => R() },
  javascript_tool: { keys: ["action", "text", ...TAB], fn: (ti) => ({ kind: "script", text: str(ti.text) }) },
  shortcuts_execute: { any: true, fn: () => ({ kind: "script", text: null }) },
  shortcuts_list: { keys: [...TAB], fn: () => R() },
  // spec 2026-10-06 §3.8: i percorsi del caricamento sono in `files` (config-scope li confina nel run e ne verifica l'impronta);
  // upload_image non porta percorsi (imageId): senza `files` il guard lo nega sempre
  file_upload: { keys: ["paths", "ref", "coordinate", ...TAB], fn: (ti) => ({ kind: "upload", target: targetOf(ti), files: filesOf(ti.paths) }) },
  upload_image: { keys: ["imageId", "ref", "coordinate", "filename", ...TAB], fn: (ti) => ({ kind: "upload", target: targetOf(ti) }) },
  tabs_context: { keys: ["createIfEmpty"], fn: () => R() },
  tabs_context_mcp: { keys: ["createIfEmpty"], fn: () => R() },
  tabs_create: { keys: ["foreground"], fn: () => R({ switches: true }) },
  tabs_create_mcp: { keys: ["foreground"], fn: () => R({ switches: true }) },
  tabs_close: { keys: [...TAB], fn: () => R({ switches: true }) },
  tabs_close_mcp: { keys: [...TAB], fn: () => R({ switches: true }) },
  tabs_select: { keys: [...TAB], fn: () => R({ switches: true }) },
  resize_window: { keys: ["preset", "width", "height", "colorScheme", ...TAB], fn: () => R() },
  read_console_messages: { keys: ["limit", "onlyErrors", "pattern", "clear", ...TAB], fn: () => R() },
  read_network_requests: { keys: ["limit", "requestId", "urlPattern", "clear", ...TAB], fn: () => R() },
  list_connected_browsers: { keys: [], fn: () => R() },
  select_browser: { keys: ["browserId", "deviceId", "id", "name"], fn: () => R({ switches: true }) },
  switch_browser: { keys: ["browserId", "deviceId", "id", "name"], fn: () => R({ switches: true }) },
  preview_start: { keys: ["name", "url"], fn: (ti) => ({ kind: "navigate", url: str(ti.url), switches: true }) },
  preview_stop: { keys: ["serverId"], fn: () => R() },
  preview_list: { keys: [], fn: () => R() },
  preview_logs: { keys: ["serverId", "level", "lines", "search"], fn: () => R() },
};

// ---- Playwright MCP ----
const EL = ["element", "ref"];
const PW_OPS = {
  navigate: { keys: ["url"], fn: (ti) => ({ kind: "navigate", url: str(ti.url) }) },
  navigate_back: { keys: [], fn: () => ({ kind: "navigate", history: true, historyKind: "back", url: null }) },
  navigate_forward: { keys: [], fn: () => ({ kind: "navigate", history: true, historyKind: "forward", url: null }) },
  click: { keys: [...EL, "doubleClick", "button", "modifiers"], fn: (ti) => ({ kind: "click", target: targetOf(ti) }) },
  type: { keys: [...EL, "text", "submit", "slowly"], fn: (ti) => { const text = str(ti.text) ?? ""; return { kind: "input", target: targetOf(ti), text, submits: ti.submit === true || /[\r\n]/.test(text) }; } },
  fill_form: { keys: ["fields"], fn: (ti) => ({ kind: "input", text: valuesText(ti.fields) }) },
  select_option: { keys: [...EL, "values"], fn: (ti) => ({ kind: "input", target: targetOf(ti), text: Array.isArray(ti.values) ? ti.values.join("\n") : null }) },
  press_key: { keys: ["key"], fn: (ti) => ({ kind: "input", text: str(ti.key), submits: ENTER.test(str(ti.key) ?? "") }) },
  hover: { keys: [...EL], fn: (ti) => R({ target: targetOf(ti) }) },
  drag: { keys: ["startElement", "startRef", "endElement", "endRef"], fn: () => ({ kind: "input" }) },
  drop: { keys: [...EL, "startElement", "startRef", "endElement", "endRef"], fn: () => ({ kind: "input" }) },
  file_upload: { keys: ["paths"], fn: (ti) => ({ kind: "upload", files: filesOf(ti.paths) }) },
  evaluate: { keys: ["function", ...EL], fn: (ti) => ({ kind: "script", text: str(ti.function) }) },
  // K6.3: boxes/depth/target sono parametri di sola lettura (riquadri per le maschere delle evidenze)
  snapshot: { keys: ["filename", "boxes", "depth", "target"], fn: (ti) => R({ outputs: outputsOf(ti, ["filename"]) }) },
  take_screenshot: { keys: ["type", "filename", ...EL, "fullPage"], fn: (ti) => R({ outputs: outputsOf(ti, ["filename"]) }) },
  tabs: { keys: ["action", "index"], fn: (ti) => (ti.action === "list" ? R() : ["select", "new", "close"].includes(ti.action) ? R({ switches: true }) : { kind: "other" }) },
  wait_for: { keys: ["time", "text", "textGone"], fn: () => R() },
  handle_dialog: { keys: ["accept", "promptText"], fn: (ti) => ({ kind: "dialog", submits: ti.accept === true }) },
  close: { keys: [], fn: () => R({ switches: true }) },
  resize: { keys: ["width", "height"], fn: () => R() },
  console_messages: { keys: ["onlyErrors", "level", "filename"], fn: (ti) => R({ outputs: outputsOf(ti, ["filename"]) }) },
  network_requests: { keys: ["includeStatic", "filename"], fn: (ti) => R({ outputs: outputsOf(ti, ["filename"]) }) },
  network_request: { keys: ["index", "id"], fn: () => R() },
  find: { keys: ["query", "text", ...EL], fn: () => R() },
  emulate_media: { keys: ["media", "colorScheme", "reducedMotion", "forcedColors"], fn: () => R() },
  // browser_run_code_unsafe: codice arbitrario nel processo del server (anche da `filename`) ⇒ sempre other.
};

// 11/12/2026 (punto 1): i file che il server di DevTools scrive davvero (writes), anche per una chiamata non classificata.
const withWrites = (family, op, ti, out) => {
  if (family !== "chrome-devtools") return out;
  const w = devtoolsWrites(op, ti);
  return w.length ? { ...out, writes: w } : out;
};

function apply(family, table, op, ti) {
  const spec = Object.hasOwn(table, op) ? table[op] : null;   // giro 2 (N3)
  if (!spec) return withWrites(family, op, ti, { family, op, kind: "other", submits: false, ...genericOutputs(family, ti) });
  if (Object.hasOwn(ti, "pageId") && !Number.isInteger(ti.pageId)) return withWrites(family, op, ti, { family, op, kind: "other", submits: false, unknownKeys: ["pageId (non intero)"], ...genericOutputs(family, ti) });
  if (!spec.any) {
    const unknown = Object.keys(ti).filter((k) => !spec.keys.includes(k));
    if (unknown.length) return withWrites(family, op, ti, { family, op, kind: "other", submits: false, unknownKeys: unknown, ...genericOutputs(family, ti) });
  }
  const c = spec.fn(ti);
  const out = withWrites(family, op, ti, { family, op, submits: false, ...c });
  if (!out.target) delete out.target;
  if (out.outputs && !out.outputs.length) delete out.outputs;
  const tab = tabOf(ti);
  if (tab != null) out.tab = String(tab);
  // WP07 giro 1 (C2 c): tutti gli elementi che la chiamata tocca (uid DevTools, ref Claude/Playwright, anche nei
  // moduli e nei trascinamenti), per legarli al SEL del passo attivo.
  const refs = [ti.uid, ti.ref, ti.from_uid, ti.to_uid, ti.startRef, ti.endRef,
    ...(Array.isArray(ti.elements) ? ti.elements.map((e) => e?.uid) : []), ...(Array.isArray(ti.fields) ? ti.fields.map((e) => e?.ref) : [])]
    .filter((x) => typeof x === "string" || typeof x === "number").map(String);
  out.targets = refs;
  if ((Array.isArray(ti.elements) && ti.elements.some((e) => e?.uid == null)) || (Array.isArray(ti.fields) && ti.fields.some((e) => e?.ref == null))) out.untargeted = true;
  return out;
}

function single(name, ti) {
  let m;
  if ((m = CLAUDE.exec(name))) return { server: m[1], ...apply("claude-browser", CLAUDE_OPS, m[2], ti) };
  if ((m = DEVTOOLS.exec(name))) return { server: m[1], ...apply("chrome-devtools", DEVTOOLS_OPS, m[2], ti) };
  if ((m = PLAYWRIGHT.exec(name))) {
    const op = m[2].startsWith("browser_") ? m[2].slice("browser_".length) : null;
    return { server: m[1], ...(op ? apply("playwright", PW_OPS, op, ti) : { family: "playwright", kind: "other", submits: false, ...genericOutputs("playwright", ti) }), op: m[2] };
  }
  return { server: null, family: "unknown", op: name, kind: "other", submits: false };
}

// Classifica una chiamata; browser_batch → actions[] classificate una per una
// (nomi brevi risolti sullo stesso server), kind = la più pericolosa, submits in OR.
export function classify(toolName, toolInput) {
  const name = String(toolName ?? "");
  const ti = toolInput && typeof toolInput === "object" && !Array.isArray(toolInput) ? toolInput : {};
  const m = CLAUDE.exec(name);
  if (!m || m[2] !== "browser_batch") return { tool: name, ...single(name, ti) };
  const server = m[1];
  const base = { tool: name, server, family: "claude-browser", op: "browser_batch", submits: false };
  const raw = ti.actions;
  if (!Array.isArray(raw) || raw.length === 0 || Object.keys(ti).some((k) => k !== "actions")) return { ...base, kind: "other" };
  const actions = raw.map((a) => {
    if (!a || typeof a !== "object" || typeof a.name !== "string") return { tool: null, family: "claude-browser", op: "?", kind: "other", submits: false };
    const full = a.name.startsWith("mcp__") ? a.name : `${server}__${a.name}`;
    const inner = a.input && typeof a.input === "object" && !Array.isArray(a.input) ? a.input : {};
    const x = single(full, inner);
    if (x.op === "browser_batch") return { tool: full, ...x, kind: "other" };   // niente lotti annidati
    return { tool: full, ...x };
  });
  const worst = actions.reduce((w, a) => (KIND_RANK[a.kind] > KIND_RANK[w.kind] ? a : w), actions[0]);
  return { ...base, kind: worst.kind, submits: actions.some((a) => a.submits), actions };
}
