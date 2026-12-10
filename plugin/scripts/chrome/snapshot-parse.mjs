// Parser dei tre formati di testo degli strumenti MCP del browser (K6.1, §23.5, §46.3).
// L'agente salva il risultato dello strumento in un file e lo passa agli script; gli hook
// lo leggono da tool_response. Nessun modulo esterno: è sul percorso caldo di observe-append.
//
//   parseSnapshot(text) → { format, url, title, tab, elements: [{ role, name, ref, required?, value?,
//                           checked?, disabled?, level? }], texts: [], messages: [{ text, role }], headings: [] }
//
// Formati (verificati sugli strumenti reali, 2026-09):
//  - Chrome DevTools `take_snapshot`: righe `uid=1_4 heading "Titolo" level="1"`, attributi nudi
//    (required, disabled, checked) o `k="v"`; la prima riga `uid=… RootWebArea "titolo" url="…"`.
//  - Claude browser / Claude in Chrome `read_page`: righe `textbox "valore" [ref_7] type="…"`,
//    rientro di uno spazio per livello; i controlli dentro `label "X"` prendono il nome X e il testo
//    fra virgolette è il valore; in coda `Tab Context:` con `Executed on tabId: N` e `tabId N: "titolo" (url)`.
//  - Playwright `browser_snapshot`: sezione `### Page state` con `- Page URL:`, `- Page Title:` e lo YAML
//    `- textbox "Nome" [ref=e8]: valore`, attributi fra quadre ([checked] [disabled] [level=1]).
//  - altrimenti testo semplice (get_page_text): solo texts.

import { redact } from "./redact.mjs";
import { DELETE_LABEL, normalizeLabel as normDel } from "../../hooks/lib/effect-labels.mjs";

export const MESSAGE_ROLES = new Set(["alert", "status", "alertdialog", "dialog", "log", "marquee"]);
export const FIELD_ROLES = new Set(["textbox", "searchbox", "spinbutton", "combobox", "listbox", "checkbox", "radio", "switch", "slider", "textarea"]);
const TEXT_ROLES = new Set(["StaticText", "text", "InlineTextBox", "paragraph", "generic", "none", "LineBreak"]);
const unq = (s) => s.replace(/\\(["\\])/g, "$1");
export const clean = (s) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim() : s);
// Etichetta per il confronto: minuscolo, senza accenti, spazi compattati, senza ":" o "*" finali.
export const normLabel = (s) => String(s ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim().replace(/[\s:*]+$/, "");

export function detectFormat(text) {
  const s = String(text ?? "");
  if (/^\s*uid=\S+\s+\S/m.test(s)) return "chrome-devtools";
  if (/\[ref=e\d+\]/.test(s) || /^-\s*Page URL:/m.test(s)) return "playwright";
  if (/\[ref_\d+\]/.test(s) || /^Tab Context:/m.test(s)) return "claude-browser";
  // ciclo 2: albero JSON o codifica sperimentale dopo l'intestazione di take_snapshot (DevTools 1.11+)
  if (/^##\s+Latest page snapshot\s*$/m.test(s) || devtoolsJsonTree(s)) return "chrome-devtools";
  return "text";
}

const boolAttr = (v) => v === undefined || v === "" || v === "true";

function finish(out, nodes) {
  // messaggi: un contenitore (alert/status/dialog…) = un messaggio, dal nome o dai testi discendenti.
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const msgText = new Map();
  for (const n of nodes) {
    if (MESSAGE_ROLES.has(n.role)) msgText.set(n.id, { role: n.role, parts: n.name ? [n.name] : [], named: !!n.name });
  }
  for (const n of nodes) {
    if (!n.text) continue;
    let p = n.parent;
    while (p != null && !msgText.has(p)) p = byId.get(p)?.parent ?? null;
    if (p != null && !msgText.get(p).named) msgText.get(p).parts.push(n.text);
  }
  for (const [, m] of msgText) {
    const text = clean([...new Set(m.parts)].join(" "));
    if (text) out.messages.push({ text, role: m.role });
  }
  for (const n of nodes) {
    if (n.text) { out.texts.push(n.text); out.textNodes.push({ text: n.text, ref: n.ref ?? null, box: n.box ?? null }); }
    if (n.role === "heading" && n.name) out.headings.push({ text: n.name, level: n.level ?? null });
    if (TEXT_ROLES.has(n.role) || n.role === "RootWebArea" || n.role === "label") continue;
    const e = { role: n.role, name: n.name ?? "", ref: n.ref ?? null };
    for (const k of ["required", "disabled", "checked", "value", "level", "box", "description", "placeholder", "readonly", "invalid", "multiline", "url"]) if (n[k] !== undefined) e[k] = n[k];
    out.elements.push(e);
  }
  // WP07 giro 2 (I-1): i ref di TUTTI i nodi (anche testo, generic, label, RootWebArea) per i duplicati
  out.allRefs = nodes.map((n) => n.ref).filter((r) => r != null).map(String);
  // soluzione A (registro dell'esplorazione): l'albero dei nodi (id, genitore, ruolo, ref) per sapere a quale tabella,
  // gruppo o tendina appartiene un elemento; gli altri consumatori lo ignorano
  out.nodes = nodes.map((n) => ({ id: n.id, parent: n.parent ?? null, role: n.role, ref: n.ref ?? null }));
  return out;
}

// Attributi che ciascun formato ESPONE (WP07 giro 1, spec I2): un attributo che il formato non rende è ignoto, non
// falso. Verificato sulle catture reali: Claude read_page non rende required/disabled/checked (il valore sì, come
// testo del controllo dentro il suo label); l'aria snapshot di Playwright non rende required.
export const EXPOSES = {
  "chrome-devtools": ["required", "disabled", "checked", "value", "level"],
  playwright: ["disabled", "checked", "value", "level"],
  "claude-browser": ["value"],
  text: [],
};
const base = (format) => ({ format, exposes: EXPOSES[format], url: null, title: null, tab: null, elements: [], texts: [], textNodes: [], messages: [], headings: [] });

// ---- Chrome DevTools ----
// Ciclo 2 di bug fixing (10/12/2026, formati verificati sul codice di chrome-devtools-mcp 1.11.0 e 1.16.0 e sulle catture
// reali di AVVA con il plugin ufficiale 1.11.0): dalla 1.11 lo StaticText non stampa il ruolo (`uid=2_1 "Login"`: prima il
// parser prendeva `"Login"` come ruolo e perdeva il testo); un id vuoto stampa `uid=` (1.11) o niente (1.16: radice `generic`
// di uno snapshot con selettore, nodi senza backendNodeId); in coda può esserci «[selected in the DevTools Elements panel]».
// Ruolo assente: StaticText se c'è un nome, generic altrimenti. Un id vuoto non è un ref.
const DT_LINE = /^(\s*)uid=([^\s"]*)(?:[ \t]+(?!")([^\s"]+))?(?:[ \t]+"((?:[^"\\]|\\.)*)")?(.*)$/;
// nodo senza `uid=` (1.16): ruolo in minuscolo (o un ruolo interno di Chrome) e/o nome fra virgolette, poi solo attributi;
// si legge solo dentro l'albero (dopo «## Latest page snapshot», dopo una riga uid= o come radice di un file salvato) e
// l'albero finisce alla prima riga che non è un nodo: le righe di prosa della risposta non diventano nodi
const DT_BARE = /^(\s*)(?:([a-z][\w-]*|RootWebArea|StaticText|LineBreak|InlineTextBox|ListMarker)(?=[ \t]|$))?(?:[ \t]*"((?:[^"\\]|\\.)*)")?((?:[ \t]+[A-Za-z][\w-]*(?:="(?:[^"\\]|\\.)*")?)*)[ \t]*$/;
const DT_SELECTED = /[ \t]*\[selected in the DevTools Elements panel\][ \t]*$/;
const DT_HEADER = /^##\s+Latest page snapshot\s*$/;
const DT_ATTR = /([A-Za-z][\w-]*)(?:="((?:[^"\\]|\\.)*)")?/g;
function parseDevtools(text) {
  const out = base("chrome-devtools");
  const nodes = [];
  const stack = [];
  let first = true;
  let seq = 0;
  const lines = text.split(/\r?\n/);
  const bare = (line) => { const b = DT_BARE.exec(line.replace(DT_SELECTED, "")); return b && (b[2] || b[3] != null) ? [b[0], b[1], "", b[2], b[3], b[4]] : null; };
  const firstLine = lines.find((l) => l.trim());
  let inTree = firstLine != null && !DT_LINE.test(firstLine) && !!bare(firstLine) && lines.some((l) => DT_LINE.test(l));
  for (const line of lines) {
    if (DT_HEADER.test(line)) { inTree = true; continue; }
    let m = DT_LINE.exec(line.replace(DT_SELECTED, ""));
    if (m) inTree = true;
    else if (inTree) { m = bare(line); if (!m) { inTree = false; continue; } }
    else continue;
    const [, ind, uid, rawRole, rawName, rest] = m;
    const role = rawRole ?? (rawName != null ? "StaticText" : "generic");
    const attrs = {};
    for (const a of rest.matchAll(DT_ATTR)) attrs[a[1]] = a[2] === undefined ? "" : unq(a[2]);
    if (first) {
      first = false;
      if (role === "RootWebArea") { out.title = rawName != null ? unq(rawName) : null; out.url = attrs.url ?? null; }
    }
    const depth = ind.length;
    while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop();
    const name = rawName != null ? clean(unq(rawName)) : "";
    const id = uid || `~${seq++}`;
    const n = { id, parent: stack.length ? stack[stack.length - 1].id : null, role, name, ref: uid || null };
    if (role === "StaticText") n.text = name;
    if ("required" in attrs) n.required = boolAttr(attrs.required);
    if ("disabled" in attrs) n.disabled = boolAttr(attrs.disabled);
    if ("checked" in attrs) n.checked = attrs.checked === "mixed" ? "mixed" : boolAttr(attrs.checked);
    if ("value" in attrs) n.value = attrs.value;
    if ("level" in attrs) n.level = Number(attrs.level);
    // registro dell'esplorazione (05/10/2026): aiuto, segnaposto, sola lettura, non valido, testo lungo, destinazione dei link
    if (attrs.description) n.description = attrs.description;
    if (attrs.placeholder) n.placeholder = attrs.placeholder;
    if ("readonly" in attrs) n.readonly = boolAttr(attrs.readonly);
    if ("invalid" in attrs) n.invalid = attrs.invalid !== "false";
    if ("multiline" in attrs) n.multiline = boolAttr(attrs.multiline);
    if (attrs.url && role !== "RootWebArea") n.url = attrs.url;
    nodes.push(n);
    stack.push({ depth, id });
  }
  return finish(out, nodes);
}

// Albero JSON di take_snapshot (structuredContent.snapshot, client a riga di comando: { id, role, name, …attributi,
// children }): stringhe già con escape, nessuna ambiguità di lettura.
function devtoolsJsonTree(s) {
  if (!/^\s*\{/.test(s) || !/"role"\s*:/.test(s)) return null;
  let o;
  try { o = JSON.parse(s); } catch { return null; }
  const root = o?.snapshot && typeof o.snapshot === "object" ? o.snapshot : o;
  return root && typeof root === "object" && typeof root.role === "string" ? root : null;
}
function treeNodes(root, out) {
  const nodes = [];
  let seq = 0;
  const walk = (o, parent) => {
    if (!o || typeof o !== "object" || nodes.length > 200000) return;
    const id = typeof o.id === "string" && o.id ? o.id : `~${seq++}`;
    const ref = typeof o.id === "string" && o.id ? o.id : null;
    const role = typeof o.role === "string" && o.role ? (o.role === "none" ? "none" : o.role) : (o.name ? "StaticText" : "generic");
    const name = typeof o.name === "string" ? clean(o.name) : "";
    const n = { id, parent, role, name, ref };
    if (role === "StaticText") n.text = name;
    if (o.required !== undefined) n.required = o.required === true || o.required === "true";
    if (o.disabled !== undefined) n.disabled = o.disabled === true || o.disabled === "true";
    if (o.checked !== undefined) n.checked = o.checked === "mixed" ? "mixed" : o.checked === true || o.checked === "true";
    if (typeof o.value === "string" || typeof o.value === "number") n.value = String(o.value);
    if (o.level !== undefined) n.level = Number(o.level);
    for (const k of ["description", "placeholder"]) if (typeof o[k] === "string" && o[k]) n[k] = o[k];
    if (o.readonly !== undefined) n.readonly = o.readonly === true || o.readonly === "true";
    if (o.invalid !== undefined) n.invalid = o.invalid !== false && o.invalid !== "false";
    if (o.multiline !== undefined) n.multiline = o.multiline === true || o.multiline === "true";
    if (typeof o.url === "string" && role !== "RootWebArea") n.url = o.url;
    if (!nodes.length && role === "RootWebArea") { out.title = name || null; out.url = typeof o.url === "string" ? o.url : null; }
    nodes.push(n);
    for (const c of Array.isArray(o.children) ? o.children : []) walk(c, id);
  };
  walk(root, null);
  return nodes;
}
function parseDevtoolsJson(root) {
  const out = base("chrome-devtools");
  return finish(out, treeNodes(root, out));
}

// Codifiche sperimentali (--experimentalDataFormat=toon|gcf, pacchetti esterni non verificabili qui): si legge al meglio la
// forma TOON a elenco (`id: …`, `role: …`, `name: …`, `- ` per ogni figlio), si tracciano in `warnings` e nessun ref si lega
// (formatMismatch). Un'altra codifica: solo il testo, con l'avviso. Mai un'eccezione (decisione dell'utente: «quando va in
// errore non si deve bloccare subito ma deve fare quello che può e tracciare l'errore»).
const TOON_KV = /^(\s*)(-\s+)?([A-Za-z][\w-]*)(?:\[\d+\](?:\{[^}]*\})?)?:\s*(.*)$/;
const toonValue = (v) => { const s = v.trim(); const q = /^"((?:[^"\\]|\\.)*)"$/.exec(s); if (!q) return s; try { return JSON.parse(`"${q[1]}"`); } catch { return q[1]; } };
function devtoolsEncoded(text) {
  const lines = text.split(/\r?\n/);
  const h = lines.findIndex((l) => DT_HEADER.test(l));
  if (h < 0) return null;
  const body = lines.slice(h + 1).filter((l) => l.trim() && !/^##\s/.test(l));
  if (!body.length || body.some((l) => DT_LINE.test(l))) return null;
  const toon = body.filter((l) => TOON_KV.test(l)).length >= Math.max(2, Math.floor(body.length * 0.6)) && body.some((l) => /^\s*(-\s+)?role:/.test(l));
  if (!toon) {
    const out = parseText(text);
    out.format = "chrome-devtools";
    out.exposes = EXPOSES["chrome-devtools"];
    out.formatMismatch = "encoded";
    out.warnings = ["snapshot di Chrome DevTools in una codifica non riconosciuta (--experimentalDataFormat?): letto solo come testo, nessun ref legato"];
    return out;
  }
  // TOON a elenco → albero: ogni `- ` apre un nodo figlio del nodo con il rientro minore più vicino
  const root = { children: [] };
  const stack = [{ ind: -1, node: root }];
  let cur = null;
  for (const l of body) {
    const m = TOON_KV.exec(l);
    if (!m) continue;
    const [, ind, dash, key, val] = m;
    const level = ind.length;
    if (dash || !cur) {
      while (stack.length > 1 && stack[stack.length - 1].ind >= level) stack.pop();
      const node = { children: [] };
      (stack[stack.length - 1].node.children).push(node);
      stack.push({ ind: level, node });
      cur = node;
    }
    if (key === "children") continue;
    if (val !== "") cur[key] = toonValue(val);
  }
  const top = root.children.length === 1 ? root.children[0] : { role: "generic", children: root.children };
  const out = base("chrome-devtools");
  finish(out, treeNodes(top, out));
  out.formatMismatch = "toon";
  out.warnings = ["snapshot di Chrome DevTools in codifica TOON (--experimentalDataFormat=toon): letto al meglio, nessun ref legato"];
  return out;
}

// ---- Claude browser / Claude in Chrome ----
const CL_LINE = /^(\s*)(?:-\s+)?([A-Za-z][\w-]*)(?:\s+"((?:[^"\\]|\\.)*)")?(?:\s+\[(ref_\d+)\])?(.*)$/;
function tabContext(text) {
  const i = text.lastIndexOf("Tab Context:");
  if (i < 0) return null;
  const tail = text.slice(i);
  const ex = /Executed on tabId:\s*(\S+)/.exec(tail);
  if (!ex) return null;
  const esc = ex[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`tabId\\s+${esc}:\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*\\((\\S+)\\)\\s*$`, "m").exec(tail);
  return { tab: ex[1], title: m ? unq(m[1]) : null, url: m ? m[2] : null };
}
function parseClaude(text) {
  const out = base("claude-browser");
  const ctx = tabContext(text);
  if (ctx) { out.tab = ctx.tab; out.title = ctx.title; out.url = ctx.url; }
  const body = text.split(/^(?:Viewport:|Tab Context:)/m)[0];
  const nodes = [];
  const stack = [];
  let seq = 0;
  for (const line of body.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = CL_LINE.exec(line);
    if (!m) continue;
    const [, ind, role, rawName, ref, rest] = m;
    if (!ref && rawName == null && !/^(StaticText|text)$/.test(role)) {
      // riga senza riferimento né nome: contenitore anonimo (es. "form") o testo non strutturato
      if (!/^[a-z]+$/i.test(line.trim())) continue;
    }
    const depth = ind.length;
    while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop();
    const parent = stack.length ? stack[stack.length - 1] : null;
    const id = ref ?? `n${seq++}`;
    const quoted = rawName != null ? clean(unq(rawName)) : "";
    const n = { id, parent: parent?.id ?? null, role, name: quoted, ref: ref ?? null };
    const attrs = {};
    for (const a of (rest ?? "").matchAll(DT_ATTR)) attrs[a[1]] = a[2] === undefined ? "" : unq(a[2]);
    if (FIELD_ROLES.has(role)) {
      // dentro un label: il nome è l'etichetta, il testo fra virgolette è il valore
      if (parent?.label != null) { n.name = parent.label; if (quoted) n.value = quoted; }
      if ("required" in attrs) n.required = boolAttr(attrs.required);
      if ("checked" in attrs) n.checked = boolAttr(attrs.checked);
      if ("value" in attrs) n.value = attrs.value;
    }
    if ("disabled" in attrs) n.disabled = boolAttr(attrs.disabled);
    if ("level" in attrs) n.level = Number(attrs.level);
    if (role === "StaticText" || role === "text") n.text = quoted;
    nodes.push(n);
    stack.push({ depth, id, label: role === "label" ? quoted : null });
  }
  return finish(out, nodes);
}

// ---- Playwright ----
const PW_LINE = /^(\s*)- ([A-Za-z/][\w/-]*)(?: "((?:[^"\\]|\\.)*)")?((?: \[[^\]]*\])*)(:)?(?: (.*))?$/;
function parsePlaywright(text) {
  const out = base("playwright");
  const state = text.indexOf("### Page state");
  const head = state >= 0 ? text.slice(state) : text;
  const u = /^- Page URL:\s*(\S+)\s*$/m.exec(head);
  const t = /^- Page Title:\s*(.*?)\s*$/m.exec(head);
  out.url = u ? u[1] : null;
  out.title = t ? t[1] : null;
  const nodes = [];
  const stack = [];
  let seq = 0;
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^- Page Snapshot:/.test(l));
  for (const line of start >= 0 ? lines.slice(start + 1) : lines) {
    if (/^(###|```)/.test(line) || /^- Page (URL|Title|Snapshot):/.test(line)) continue;
    const m = PW_LINE.exec(line);
    if (!m) continue;
    const [, ind, role, rawName, brackets, , content] = m;
    if (role.startsWith("/")) continue;   // /url: …, /placeholder: …
    const depth = ind.length;
    while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop();
    const parent = stack.length ? stack[stack.length - 1] : null;
    const attrs = {};
    for (const b of (brackets ?? "").matchAll(/\[([^\]=]+)(?:=([^\]]*))?\]/g)) attrs[b[1]] = b[2] === undefined ? "" : b[2];
    const id = attrs.ref ?? `n${seq++}`;
    const n = { id, parent: parent?.id ?? null, role, name: rawName != null ? clean(unq(rawName)) : "", ref: attrs.ref ?? null };
    const body = content != null ? clean(content.replace(/^"(.*)"$/, "$1")) : null;
    if (role === "text") n.text = body ?? n.name;
    else if (body) {
      if (FIELD_ROLES.has(role)) n.value = body;
      else if (!n.name) n.name = body;
      else n.text = body;
    }
    if ("required" in attrs) n.required = boolAttr(attrs.required);
    if ("disabled" in attrs) n.disabled = boolAttr(attrs.disabled);
    if ("checked" in attrs) n.checked = attrs.checked === "mixed" ? "mixed" : boolAttr(attrs.checked);
    if ("level" in attrs) n.level = Number(attrs.level);
    // browser_snapshot con boxes: true ⇒ [box=x,y,w,h] (pixel CSS del viewport): servono a capture per le maschere
    if (/^-?[\d.]+,-?[\d.]+,[\d.]+,[\d.]+$/.test(attrs.box ?? "")) { const [x, y, w, h] = attrs.box.split(",").map(Number); n.box = { x, y, w, h }; }
    if (!FIELD_ROLES.has(role) && !MESSAGE_ROLES.has(role) && TEXT_ROLES.has(role) && n.name && !n.text) n.text = n.name;
    nodes.push(n);
    stack.push({ depth, id });
  }
  return finish(out, nodes);
}

function parseText(text) {
  const out = base("text");
  const u = /^\s*(?:page\s+)?url:\s*(\S+)/im.exec(text);
  const t = /^\s*(?:page\s+)?title:\s*(.+?)\s*$/im.exec(text);
  out.url = u ? u[1] : null;
  out.title = t ? t[1] : null;
  out.texts = text.split(/\r?\n/).map(clean).filter(Boolean);
  return out;
}

// WP07 giro 3 (I-A): con family (la famiglia dello strumento che ha prodotto il testo) si legge SOLO con il parser di
// quella famiglia: il formato non si fiuta dal contenuto, che la pagina controlla in parte (Claude read_page stampa
// placeholder e valori grezzi, a capo compresi). Un formato fiutato diverso dalla famiglia resta in formatMismatch
// (il chiamante non lega alcun ref). Il testo semplice (nessun formato strutturato) si legge come testo.
// ciclo 2: DevTools in albero JSON o in una codifica sperimentale prima del parser a righe
const devtoolsAny = (s) => { const j = devtoolsJsonTree(s); if (j) return parseDevtoolsJson(j); return devtoolsEncoded(s) ?? parseDevtools(s); };
const PARSERS = { "chrome-devtools": devtoolsAny, "claude-browser": parseClaude, playwright: parsePlaywright };
export function parseSnapshot(text, { family = null } = {}) {
  const s = String(text ?? "");
  const f = detectFormat(s);
  if (family && Object.hasOwn(PARSERS, family)) {
    if (f === "text") return parseText(s);
    const out = PARSERS[family](s);
    if (f !== family) out.formatMismatch = f;
    return out;
  }
  if (f === "chrome-devtools") return devtoolsAny(s);
  if (f === "claude-browser") return parseClaude(s);
  if (f === "playwright") return parsePlaywright(s);
  return parseText(s);
}

// Testo di una tool_response MCP: stringa, array di blocchi { type: "text", text } o { content: [...] }.
// Guard sulla grandezza tolto (27/10/2026, decisione dell'utente): le pagine con miniature in base64 (Analytics Launchpad)
// davano snapshot di decine di MB e un valore fra virgolette di oltre ~10 MB faceva esplodere le regex dei valori
// (Maximum call stack size exceeded) ⇒ observe-append falliva e il marcatore della chiamata restava aperto. Ogni data URI
// in base64 si sostituisce con un segnaposto PRIMA di ogni lettura (parser, redazione, legame, registro, OBS).
// Solo i caratteri del base64 (niente spazi né a capo: una riga successiva non si tocca mai); una sequenza che contiene
// un token di ref (uid=… dopo un carattere non di parola) non è base64 e resta com'è (i controlli del legame la vedono).
export const DATA_URI_PLACEHOLDER = "data:…(base64 omesso)";
const DATA_URI = /data:[\w.+/-]*(?:;[\w.+-]+=[\w.+%-]*)*;base64,[A-Za-z0-9+/=_-]+/gi;
const REF_TOKEN = /[^\w]uid=\w/;
// 28/10/2026 (blocco dal vivo: logo di Analytics, una sola riga di ~555.000 caratteri, il click restava negato): anche i
// data URI lunghi NON in base64 (svg percent-encoded, base64url, parametri insoliti) si sostituiscono. Un data URI oltre 200
// caratteri non è mai un nome né un ref: dal `data:` al prossimo apice doppio o a capo (stesso controllo dei ref).
// Scansione a indici (non una regex: su valori di decine di MB una regex va in stack overflow).
const DATA_HEAD = /^data:[\w.+/-]*[;,]/i;
// Lineare: ogni carattere si esamina una volta (dopo uno span rifiutato si riparte da `end`, mai da i + 5). Dello span si
// tiene in coda un suffisso di 40 caratteri: un'etichetta di cancellazione nascosta in fondo a un valore lungo resta
// visibile ai guard (isDeleteLabel).
const KEEP_TAIL = 40;
// Rilievo di sicurezza (28/10/2026): una parola di cancellazione nel mezzo dello span omesso non si perde: resta nel segnaposto.
const DEL_RE = new RegExp(DELETE_LABEL.source, "gi");
const deleteWords = (span) => { const w = [...new Set((span.match(DEL_RE) ?? []).map((x) => x.toLowerCase()))].slice(0, 5); return w.length ? ` [${w.join(" ")}]` : ""; };
function stripLongDataUris(text) {
  const re = /data:/gi;
  let out = "";
  let from = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    const i = m.index;
    if (!DATA_HEAD.test(text.slice(i, i + 200))) continue;
    let end = i;
    while (end < text.length && text[end] !== '"' && text[end] !== "\n" && text[end] !== "\r") end++;
    if (end - i > 200 && !REF_TOKEN.test(text.slice(i, end))) { out += text.slice(from, i) + DATA_URI_PLACEHOLDER + deleteWords(normDel(text.slice(i, end))) + text.slice(end - KEEP_TAIL, end); from = end; }
    re.lastIndex = Math.max(end, i + 5);
  }
  return out + text.slice(from);
}
export function stripDataUris(text) {
  if (typeof text !== "string" || !/data:/i.test(text)) return text;
  const sub = (m) => (REF_TOKEN.test(m) ? m : DATA_URI_PLACEHOLDER);
  return stripLongDataUris(/;base64,/i.test(text) ? text.replace(DATA_URI, sub) : text);
}
// Stessa sostituzione sui blocchi di testo di una risposta MCP (stringa, elenco di blocchi o { content }).
export function stripResponseDataUris(resp) {
  const blocks = (bs) => bs.map((b) => (b && typeof b === "object" && b.type === "text" && typeof b.text === "string" ? { ...b, text: stripDataUris(b.text) } : b));
  if (typeof resp === "string") return stripDataUris(resp);
  if (Array.isArray(resp)) return blocks(resp);
  if (resp && typeof resp === "object" && Array.isArray(resp.content)) return { ...resp, content: blocks(resp.content) };
  return resp;
}

export function responseText(resp) {
  if (typeof resp === "string") return resp;
  const blocks = Array.isArray(resp) ? resp : resp && typeof resp === "object" && Array.isArray(resp.content) ? resp.content : [];
  return blocks.filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
}
export function responseHasImage(resp) {
  const blocks = Array.isArray(resp) ? resp : resp && typeof resp === "object" && Array.isArray(resp.content) ? resp.content : [];
  return blocks.some((b) => b && typeof b === "object" && b.type === "image");
}

// ---- firma della pagina (§20.1): percorso normalizzato (senza id, numeri, query) + titolo principale ----
export const ID_SEG = /^(\d+|[0-9a-f]{8,}|[0-9a-f-]{16,}|.*\d{3,}.*)$/i;
export const slug = (s) => String(s ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
export function normalizePath(url) {
  let u;
  try { u = new URL(String(url)); } catch { return null; }
  if (!/^(https?|file):$/.test(u.protocol)) return null;
  const segs = u.pathname.split("/").filter(Boolean).map((x) => { try { return decodeURIComponent(x); } catch { return x; } })
    .map((x) => x.toLowerCase().replace(/\.(html?|do|aspx?|jsp|php)$/, ""))
    .filter((x) => x && !ID_SEG.test(x));
  return segs.join("/");
}
export function mainHeading(page) {
  const h = page?.headings ?? [];
  return (h.find((x) => x.level === 1) ?? h[0])?.text ?? null;
}
// WP07 giro 1 (spec I3): il titolo si redige (profilo) PRIMA dello slug — dopo, la redazione non lo riconosce più.
export function pageSignature(page, { profile = "strict" } = {}) {
  // seconda revisione (soluzione A): anche il percorso si redige (un'e-mail o un codice nel percorso non entra nella firma)
  const p = page?.url ? redact(normalizePath(page.url), { profile }) : null;
  const raw = mainHeading(page);
  const h = raw ? redact(raw, { profile }) : null;
  if (p == null && !h) return null;
  return `${p ?? ""}${h ? `#${slug(h)}` : ""}`;
}
