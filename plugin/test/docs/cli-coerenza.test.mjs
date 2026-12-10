// Coerenza fra le invocazioni degli script scritte nei documenti (agenti, comandi, skill e riferimenti, MANUAL, README)
// e le CLI reali in scripts/**: lo script esiste, il sotto-comando esiste, ogni --opzione usata è letta dal codice
// dello script (o del modulo a cui il sotto-comando delega) e un'opzione usata senza valore è dichiarata booleana.
// Analisi statica, senza eseguire gli script: il testo d'aiuto (template literal su più righe) e i commenti non
// contano come "accettata", conta solo il codice che legge l'opzione.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname, resolve, relative } from "node:path";
import { ROOT } from "../helpers/hook-env.mjs";

const rel = (p) => relative(ROOT, p).replace(/\\/g, "/");

function walk(dir, pred, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, pred, out);
    else if (pred(p)) out.push(p);
  }
  return out;
}

const md = (p) => p.endsWith(".md");
export const DOCS = [
  ...walk(join(ROOT, "agents"), md),
  ...walk(join(ROOT, "agent-references"), md),   // perf-2: procedure rare degli agenti, lette su richiesta
  ...walk(join(ROOT, "commands"), md),
  ...walk(join(ROOT, "skills"), md),
  join(ROOT, "docs", "MANUAL.md"),
  join(ROOT, "README.md"),
  join(ROOT, "MANUALE-UTENTE.md"),
  join(ROOT, "docs", "orchestration.md"),
  join(ROOT, "docs", "GUIDA-PRIMO-USO.md"),
].filter(existsSync);

// ---------------------------------------------------------------------------------------------------------------
// Lato documenti: `node "${CLAUDE_PLUGIN_ROOT}/scripts/<x>.mjs" …`, `node scripts/<x>.mjs …`, `node plugin/scripts/…`.

// Anche i messaggi rivolti al modello nel codice (suggerimenti dei guard e degli script, dispatch-table, aiuto "uso:").
export const CODE_SOURCES = [
  ...walk(join(ROOT, "hooks"), (p) => /\.(mjs|json)$/.test(p)),
  ...walk(join(ROOT, "scripts"), (p) => p.endsWith(".mjs")),
];

const INVOCATION = /node\s+"?(?:\$\{CLAUDE_PLUGIN_ROOT\}\/|\$CLAUDE_PLUGIN_ROOT\/|<plugin>\/|(?:\.\/)?plugin\/)?(scripts\/[A-Za-z0-9_./-]+?\.mjs)"?/g;

// Gli argomenti dopo lo script, fino a fine riga, backtick, pipe, redirezione, `&&`, `;`, freccia o commento "  (…".
export function tokenize(s) {
  const toks = [];
  let i = 0;
  while (i < s.length) {
    while (s[i] === " " || s[i] === "\t") i++;
    if (i >= s.length) break;
    const c = s[i];
    if ("`|;>#(→".includes(c) || (c === "&" && s[i + 1] === "&") || (c === "2" && s[i + 1] === ">")) break;
    if (c === '"' || c === "'") {
      const j = s.indexOf(c, i + 1);
      if (j < 0) { toks.push(s.slice(i)); break; }
      toks.push(s.slice(i, j + 1)); i = j + 1; continue;
    }
    if (c === "<" && /^<[^<>`]*>/.test(s.slice(i))) {   // segnaposto anche con spazi: <file del piano>
      const j = s.indexOf(">", i);
      let k = j + 1;
      while (k < s.length && !/[\s`;]/.test(s[k])) k++;
      toks.push(s.slice(i, k)); i = k; continue;
    }
    let j = i;
    while (j < s.length && !/[\s`;]/.test(s[j])) {
      if (s[j] === '"') { const k = s.indexOf('"', j + 1); j = k < 0 ? s.length : k + 1; } else j++;
    }
    toks.push(s.slice(i, j));
    i = j;
    if (s[i] === ";" || /^\s{2,}\(/.test(s.slice(i))) break;
  }
  return toks;
}

// prose: nei sorgenti di codice l'invocazione può stare dentro una frase ("node … build dopo aver …"): una parola
// che lo script non conosce chiude l'invocazione invece di essere segnalata.
export function extractInvocations(files, { prose = false } = {}) {
  const out = [];
  for (const f of files) {
    const lines = readFileSync(f, "utf8").replace(/\\"/g, '"').split(/\r?\n/);
    for (let n = 0; n < lines.length; n++) {
      // continuazione di riga della shell
      let line = lines[n];
      let k = n;
      while (/\\\s*$/.test(line) && k + 1 < lines.length) line = line.replace(/\\\s*$/, " ") + lines[++k].trim();
      for (const m of line.matchAll(INVOCATION)) {
        const tail = line.slice(m.index + m[0].length);
        out.push({ file: rel(f), line: n + 1, script: m[1], tokens: tokenize(tail), raw: line.trim(), prose });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Lato script: il codice senza commenti, senza testo d'aiuto (template literal su più righe) e senza regex letterali.

const REGEX_PREV = new Set([..."(,=:[!&|?{};+-*%<>~^"]);
const PLAIN = /[^"'`/{}]+/y;        // tratti senza stringhe, template, commenti, regex né graffe: copiati in blocco
const TPL_PLAIN = /[^`\\$]+/y;
export function codeOnly(src) {
  let i = 0;
  const n = src.length;
  let lastSig = "";
  let lastWord = "";
  function readTemplate() {
    // i alla posizione dopo il backtick d'apertura; restituisce [testo letterale, codice delle espressioni]
    let lit = "", code = "";
    while (i < n) {
      TPL_PLAIN.lastIndex = i;
      const m = TPL_PLAIN.exec(src);
      if (m) { lit += m[0]; i += m[0].length; continue; }
      const c = src[i];
      if (c === "\\") { lit += src.slice(i, i + 2); i += 2; continue; }
      if (c === "`") { i++; break; }
      if (c === "$" && src[i + 1] === "{") {
        i += 2;
        code += " " + readCode("}") + " ";
        lit += "${}";
        continue;
      }
      lit += c; i++;
    }
    return [lit, code];
  }
  function readCode(until) {
    let acc = "";
    let depth = 0;
    while (i < n) {
      PLAIN.lastIndex = i;
      const p = PLAIN.exec(src);
      if (p) {
        acc += p[0]; i += p[0].length;
        const tr = p[0].trimEnd();
        if (tr) {
          const w = /[A-Za-z_$][\w$]*$/.exec(tr);
          lastSig = w ? "w" : tr[tr.length - 1];
          lastWord = w ? w[0] : "";
        }
        continue;
      }
      const c = src[i];
      if (until && c === until && depth === 0) { i++; return acc; }
      if (c === "{" || c === "}") { depth += c === "{" ? 1 : -1; acc += c; i++; lastSig = c; lastWord = ""; continue; }
      if (c === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") i++; continue; }
      if (c === "/" && src[i + 1] === "*") { const j = src.indexOf("*/", i + 2); i = j < 0 ? n : j + 2; continue; }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < n && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
        acc += src.slice(i, j + 1); i = j + 1; lastSig = c; lastWord = ""; continue;
      }
      if (c === "`") {
        i++;
        const [lit, code] = readTemplate();
        acc += (lit.includes("\n") ? "``" : "`" + lit + "`") + code;
        lastSig = "`"; lastWord = ""; continue;
      }
      if (c === "/" && (REGEX_PREV.has(lastSig) || lastSig === "" || ["return", "typeof", "case", "of", "in"].includes(lastWord))) {
        let j = i + 1, cls = false;
        while (j < n && src[j] !== "\n") {
          if (src[j] === "\\") { j += 2; continue; }
          if (src[j] === "[") cls = true; else if (src[j] === "]") cls = false; else if (src[j] === "/" && !cls) break;
          j++;
        }
        j++;
        while (j < n && /[a-z]/.test(src[j])) j++;
        acc += "/regex/"; i = j; lastSig = "/"; lastWord = ""; continue;
      }
      acc += c; lastSig = c; lastWord = ""; i++;   // "/" di divisione
    }
    return acc;
  }
  return readCode(null);
}

const memo = (fn) => { const m = new Map(); return (k) => { if (!m.has(k)) m.set(k, fn(k)); return m.get(k); }; };
const code = memo((file) => (existsSync(file) ? codeOnly(readFileSync(file, "utf8")) : ""));

// Le opzioni lette dal codice: "--x" in una stringa, opts.x, opts["x"], opt("x"), flags: ["x"].
export function readOptions(c) {
  const s = new Set();
  for (const m of c.matchAll(/--([a-z][a-z0-9-]*)/g)) s.add(m[1]);
  for (const m of c.matchAll(/\bopts\??\.([A-Za-z_][A-Za-z0-9_]*)/g)) s.add(m[1]);
  for (const m of c.matchAll(/\bopts\??\.?\[\s*["'`]([a-z][a-z0-9-]*)["'`]\s*\]/g)) s.add(m[1]);
  for (const m of c.matchAll(/\bopt\(\s*["'`]([a-z][a-z0-9-]*)["'`]/g)) s.add(m[1]);
  for (const m of c.matchAll(/Object\.hasOwn\(\s*opts\s*,\s*["'`]([a-z][a-z0-9-]*)["'`]/g)) s.add(m[1]);
  // nomi composti: opts[`${k}-file`] con k fra i letterali dell'elenco che lo precede (["intent", "assumption", …])
  for (const m of c.matchAll(/\bopts\[`\$\{\}([a-z0-9-]+)`[^\]]*\]/g)) s.add(`*${m[1]}`);
  for (const f of declaredFlags(c)) s.add(f);
  return s;
}
const acceptsOption = (set, o) => set.has(o) || [...set].some((x) => x.startsWith("*") && o.endsWith(x.slice(1)));

// Booleani dichiarati: parseArgs(…, { flags: [...] }) di scripts/lib/args.mjs, Set di "--x" (BOOL_FLAGS), includes("--x").
export function declaredFlags(c) {
  const s = new Set(["help", "json"]);
  for (const m of c.matchAll(/flags\s*:\s*\[([^\]]*)\]/g)) for (const f of m[1].matchAll(/["'`]([a-z][a-z0-9-]*)["'`]/g)) s.add(f[1]);
  for (const m of c.matchAll(/new Set\(\s*\[([^\]]*)\]\s*\)/g)) for (const f of m[1].matchAll(/["'`]--([a-z][a-z0-9-]*)["'`]/g)) s.add(f[1]);
  for (const m of c.matchAll(/\.includes\(\s*["'`]--([a-z][a-z0-9-]*)["'`]\s*\)/g)) s.add(m[1]);
  for (const m of c.matchAll(/Object\.hasOwn\(\s*opts\s*,\s*["'`]([a-z][a-z0-9-]*)["'`]/g)) s.add(m[1]);
  for (const m of c.matchAll(/["'`]([a-z][a-z0-9-]*)["'`]\s+in\s+opts\b/g)) s.add(m[1]);
  return s;
}

const usesSharedParser = (c) => /\bparseArgs\(/.test(c) && !/function parseArgs\(/.test(c);

const importMap = memo((file) => {
  const c = readFileSync(file, "utf8");
  const map = new Map();
  for (const m of c.matchAll(/import\s+([^;]*?)\s+from\s+["'](\.{1,2}\/[^"']+\.mjs)["']/g)) {
    const target = resolve(dirname(file), m[2]);
    const named = /\{([^}]*)\}/.exec(m[1]);
    if (named) for (const part of named[1].split(",")) {
      const p = part.trim().split(/\s+as\s+/);
      const id = (p[1] ?? p[0]).trim();
      if (id) map.set(id, target);
    }
    const ns = /\*\s+as\s+([\w$]+)/.exec(m[1]);
    if (ns) map.set(ns[1], target);
    const def = /^([\w$]+)\s*(,|$)/.exec(m[1].trim());
    if (def) map.set(def[1], target);
  }
  return map;
});

const wordRe = (w) => new RegExp(`["'\`]${w}["'\`]|(^|[\\s{,])${w}\\s*:`, "m");
const knowsWord = (file, w) => wordRe(w).test(code(file));

// Il modulo a cui un sotto-comando delega: sulla riga che nomina il sotto-comando, un import() dinamico
// o la chiamata di un identificatore importato da un modulo locale.
function delegates(file, w) {
  const re = wordRe(w);
  const imap = importMap(file);
  const out = new Set();
  for (const line of code(file).split("\n")) {
    if (!re.test(line)) continue;
    for (const m of line.matchAll(/import\s*\(\s*["'](\.{1,2}\/[^"']+\.mjs)["']/g)) out.add(resolve(dirname(file), m[1]));
    for (const m of line.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) if (imap.has(m[1])) out.add(imap.get(m[1]));
  }
  return [...out].filter(existsSync);
}

// I moduli locali che ricevono gli argomenti già letti o da leggere (workspaceCustomer(opts, env) legge opts.customer;
// runParserCli(import.meta.url, …) fa il parsing di process.argv), in profondità.
// Le righe che smistano un sotto-comando (cmd === "x", case "x", chiave x: di una tabella) non contano: lì vale delegates().
const FLOW_ARGS = /(^|,)\s*(\.\.\.)?(opts|argv|rest|positional|import\.meta\.url|process\.argv)\s*(,|$)/;
const DISPATCH_LINE = /[!=]==\s*["'][a-z][a-z0-9-]*["']|\bcase\s+["']|^\s*["']?[a-z][a-z0-9-]*["']?\s*:\s*(async\s*)?\(/;
function edgesOfLines(file, lines) {
  const imap = importMap(file);
  const out = new Set();
  for (const line of lines) {
    if (DISPATCH_LINE.test(line)) continue;
    for (const m of line.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(([^()]*)\)/g)) {
      if (FLOW_ARGS.test(m[2]) && imap.has(m[1]) && existsSync(imap.get(m[1]))) out.add(imap.get(m[1]));
    }
  }
  return [...out];
}
const flowEdges = memo((file) => edgesOfLines(file, code(file).split("\n")));
const optsFlow = memo((file) => {
  const seen = new Set();
  const stack = [file];
  while (stack.length) { const f = stack.pop(); if (seen.has(f)) continue; seen.add(f); stack.push(...flowEdges(f)); }
  return seen;
});
// Granularità per sotto-comando dentro un solo file: il blocco di `if (cmd === "x") {…}` / `} else if (cmd === "x")`
// / `case "x":` appartiene solo a x; le righe fuori da ogni blocco di smistamento sono comuni a tutti i sotto-comandi.
const SUBCMD_VAR = "(?:cmd|sub|subcmd|action|verb|command|what|positional\\[0\\])";
const DISPATCH_STMT = new RegExp(`^\\s*(\\}\\s*)?(else\\s+)?if\\s*\\(.*?\\b${SUBCMD_VAR}\\s*[!=]==\\s*["']([a-z][a-z0-9-]*)["']|^\\s*case\\s+["']([a-z][a-z0-9-]*)["']\\s*:`);
const SWITCH_SUBCMD = new RegExp(`\\bswitch\\s*\\(\\s*${SUBCMD_VAR}\\s*\\)`);
export function branchRegions(text) {
  const lines = text.split("\n");
  let lastSwitch = null;
  const owner = lines.map(() => null);   // null = comune, altrimenti Set dei sotto-comandi
  let depth = 0;
  const depthAt = [];
  const minIn = [];
  for (const l of lines) {
    depthAt.push(depth);
    let min = depth;
    for (const ch of l) { if (ch === "{") depth++; else if (ch === "}") { depth--; min = Math.min(min, depth); } }
    minIn.push(min);
  }
  depthAt.push(depth);
  for (let i = 0; i < lines.length; i++) {
    if (/\bswitch\s*\(/.test(lines[i])) lastSwitch = SWITCH_SUBCMD.test(lines[i]);
    const m = DISPATCH_STMT.exec(lines[i]);
    if (!m || (m[4] && !lastSwitch)) continue;
    const words = new Set([...lines[i].matchAll(new RegExp(`\\b${SUBCMD_VAR}\\s*[!=]==\\s*["']([a-z][a-z0-9-]*)["']|case\\s+["']([a-z][a-z0-9-]*)["']`, "g"))].map((x) => x[1] ?? x[2]));
    const mark = (k) => { owner[k] = owner[k] ?? new Set(); for (const w of words) owner[k].add(w); };
    mark(i);
    if (m[4]) {   // case "x": fino al prossimo case/default dopo il corpo, o alla chiusura dello switch
      const d = depthAt[i];
      let body = false;
      for (let k = i + 1; k < lines.length; k++) {
        if (minIn[k] < d) break;
        if (/^\s*(case\s|default\s*:)/.test(lines[k]) && depthAt[k] === d) { if (body) break; for (const x of lines[k].matchAll(/case\s+["']([a-z][a-z0-9-]*)["']/g)) words.add(x[1]); mark(k); continue; }
        body = true; mark(k);
      }
      continue;
    }
    if (!/\{\s*$/.test(lines[i])) continue;   // if su una riga sola: la riga stessa
    const inside = depthAt[i + 1];
    for (let k = i + 1; k < lines.length; k++) {
      if (minIn[k] < inside) break;
      mark(k);
    }
  }
  return { lines, owner };
}
const regionsOf = memo((file) => branchRegions(code(file)));
const optionsOf = memo((file) => readOptions(code(file)));
const flagsOf = memo((file) => declaredFlags(code(file)));
const linesFor = (file, word) => {
  const { lines, owner } = regionsOf(file);
  if (!word || !owner.some((o) => o?.has(word))) return null;
  return lines.filter((_, k) => !owner[k] || owner[k].has(word));
};
const forWord = memo((key) => {
  const [file, word] = key.split("\0");
  const l = linesFor(file, word || null);
  return l ? { options: readOptions(l.join("\n")), edges: edgesOfLines(file, l) } : { options: optionsOf(file), edges: flowEdges(file) };
});
const optionsFor = (file, word) => forWord(`${file}\0${word ?? ""}`).options;
const flowEdgesFor = (file, word) => forWord(`${file}\0${word ?? ""}`).edges;

export function check(inv) {
  const problems = [];
  const sp = join(ROOT, inv.script);
  if (!existsSync(sp)) return [{ kind: "script assente", detail: inv.script }];
  // alternative scritte in un solo token (status|show|history): ognuna dev'essere un sotto-comando
  const alt = /^[a-z][a-z0-9-]*(\|[a-z][a-z0-9-]*)+$/.test(inv.tokens[0] ?? "") ? inv.tokens[0].split("|") : null;
  if (alt) return alt.flatMap((a) => check({ ...inv, tokens: [a, ...inv.tokens.slice(1)] }));
  const words = [];
  for (const t of inv.tokens) { if (/^[a-z][a-z0-9-]*$/.test(t)) words.push(t); else break; }
  // [modulo, sotto-comando che lo riguarda]: lo script col primo, il modulo delegato col secondo
  const mods = [[sp, words[0] ?? null]];
  let cur = [sp];
  let tokens = inv.tokens;
  for (let w = 0; w < Math.min(words.length, 2); w++) {
    if (!cur.some((m) => knowsWord(m, words[w]))) {
      if (inv.prose) { tokens = tokens.slice(0, w); words.length = w; mods[0][1] = words[0] ?? null; }
      else problems.push({ kind: "sotto-comando sconosciuto", detail: words[w] });
      break;
    }
    const d = cur.flatMap((m) => delegates(m, words[w])).filter((x) => !mods.some(([p]) => p === x));
    if (d.length) { mods.push(...d.map((x) => [x, words[w + 1] ?? null])); cur = d; }
  }
  const accepted = new Set();
  const flags = new Set();
  const all = new Set();
  for (const [m, w] of mods) {
    for (const o of optionsFor(m, w)) accepted.add(o);
    for (const f of flagsOf(m)) flags.add(f);
    all.add(m);
    for (const e of flowEdgesFor(m, w)) for (const h of optsFlow(e)) all.add(h);
  }
  for (const h of all) {
    if (mods.some(([p]) => p === h)) continue;
    for (const o of optionsOf(h)) accepted.add(o);
    for (const f of flagsOf(h)) flags.add(f);
  }
  const shared = [...all].some((m) => usesSharedParser(code(m)));
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k].replace(/^\[/, "");
    const mm = /^--([A-Za-z0-9][A-Za-z0-9=-]*)/.exec(t);
    if (!mm) continue;
    let o = mm[1].replace(/[\]),.:]+$/, "");
    if (o.includes("=")) { problems.push({ kind: "--opzione=valore (il parser vuole --opzione valore)", detail: o }); o = o.split("=")[0]; }
    if (!acceptsOption(accepted, o)) { problems.push({ kind: "opzione non letta dallo script", detail: `--${o}` }); continue; }
    const next = tokens[k + 1];
    const bare = next === undefined || /^\[?--/.test(next);
    if (bare && shared && !flags.has(o)) problems.push({ kind: "opzione senza valore non dichiarata booleana (vale undefined)", detail: `--${o}` });
    // valori letterali verificabili: la tabella di decisione esiste, l'agente esiste
    if (o === "table" && /^DT-\d{3}$/.test(next ?? "") && !existsSync(join(ROOT, "decision-tables", `${next}.yaml`))) problems.push({ kind: "tabella di decisione inesistente", detail: next });
    if (o === "agent" && /^[a-z][a-z-]+$/.test(next ?? "") && next !== "agent-manager" && !existsSync(join(ROOT, "agents", `${next}.md`))) problems.push({ kind: "agente inesistente", detail: next });
  }
  return problems;
}

// Percorsi nominati (anche senza `node`, anche con le graffe scripts/config/{baseline,diff}.mjs): devono esistere.
export function pathMentions(files) {
  const out = [];
  for (const f of files) {
    const lines = readFileSync(f, "utf8").split(/\r?\n/);
    lines.forEach((line, n) => {
      for (const m of line.matchAll(/(?:(?<![\w/.-])|(?<=(?:\}|>|\bplugin)\/))((?:hooks\/(?:scripts|lib)|scripts)\/[A-Za-z0-9_./{},-]*\.mjs)/g)) {
        const p = m[1];
        const b = /^(.*)\{([^}]*)\}(.*)$/.exec(p);
        for (const x of b ? b[2].split(",").map((s) => b[1] + s.trim() + b[3]) : [p]) out.push({ file: rel(f), line: n + 1, path: x });
      }
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------

test("cli-coerenza: il lessico statico separa codice, aiuto e regex", () => {
  const src = 'const HELP = `uso:\n  --fantasma  non letta\n`;\n// --commento\nconst { opts } = parseArgs(argv, { flags: ["write"] });\nif (opts.db && rest.includes("--to")) x(/--re`"/g, `--${k}`);\n';
  const c = codeOnly(src);
  const o = readOptions(c);
  assert.ok(!o.has("fantasma") && !o.has("commento") && !o.has("re"), [...o].join(","));
  assert.ok(o.has("db") && o.has("to") && o.has("write"), [...o].join(","));
  assert.deepEqual([...declaredFlags(c)].sort(), ["help", "json", "to", "write"]);
});

test("cli-coerenza: estrazione delle invocazioni (blocchi, inline, continuazioni, commenti)", () => {
  assert.deepEqual(tokenize(' show <id> --session "${CLAUDE_SESSION_ID}" --json    (cronologia)'), ["show", "<id>", "--session", '"${CLAUDE_SESSION_ID}"', "--json"]);
  assert.deepEqual(tokenize(" verify --json`. Se è rossa"), ["verify", "--json"]);
  assert.deepEqual(tokenize(" --plan p --json | jq ."), ["--plan", "p", "--json"]);
});

test("cli-coerenza: un'invocazione sbagliata viene segnalata (script, sotto-comando, opzione, booleano)", () => {
  const k = (script, line) => check({ script, tokens: tokenize(line) }).map((p) => p.kind);
  assert.deepEqual(k("scripts/kb/non-esiste.mjs", " --json"), ["script assente"]);
  assert.deepEqual(k("scripts/kb/kb.mjs", " trova --json"), ["sotto-comando sconosciuto"]);
  assert.deepEqual(k("scripts/kb/kb.mjs", " find --fantasma 3 --json"), ["opzione non letta dallo script"]);
  assert.deepEqual(k("scripts/kb/kb.mjs", " find --top 3 --db k.db --json"), []);
  assert.deepEqual(k("scripts/digest/learn.mjs", " outcomes --confirm D --by umano --db k.db --root r --json"), []);
  // granularità per sotto-comando: --family la legge solo `clusters`, --if solo `impact`
  assert.deepEqual(k("scripts/kb/kb.mjs", " clusters --family CL-FLD --db k.db --json"), []);
  assert.deepEqual(k("scripts/kb/kb.mjs", " precedents X --family CL-FLD --if removed --db k.db --json"), ["opzione non letta dallo script", "opzione non letta dallo script"]);
  // delega a un altro modulo (kb review → review.mjs) e opzioni lette in un modulo che riceve opts (xray → workspaceCustomer)
  assert.deepEqual(k("scripts/kb/kb.mjs", " review queue --root . --customer ACME --scope SRC --json"), []);
  assert.deepEqual(k("scripts/kb/kb.mjs", " review coda --json"), ["sotto-comando sconosciuto"]);
  assert.deepEqual(k("scripts/xray/verify.mjs", " --run R --customer ACME --json"), []);
  // un'opzione con valore scritta senza valore: per il parser condiviso vale undefined
  assert.deepEqual(k("scripts/xray/verify.mjs", " --customer ACME --run --json"), ["opzione senza valore non dichiarata booleana (vale undefined)"]);
  assert.deepEqual(k("scripts/decide/dt-eval.mjs", " --table DT-999 --json"), ["tabella di decisione inesistente"]);
  assert.deepEqual(k("scripts/admin/agents.mjs", " status|show|storia --json"), ["sotto-comando sconosciuto"]);
});

test("cli-coerenza: ogni invocazione documentata corrisponde alla CLI reale dello script", () => {
  const invs = extractInvocations(DOCS);
  assert.ok(invs.length >= 250, `invocazioni trovate: ${invs.length}`);
  const bad = [];
  for (const inv of invs) for (const p of check(inv)) bad.push(`${inv.file}:${inv.line} ${inv.script} — ${p.kind}: ${p.detail}\n    ${inv.raw.slice(0, 220)}`);
  assert.deepEqual(bad, [], `\n${bad.length} incoerenze su ${invs.length} invocazioni:\n${bad.join("\n")}`);
});

test("cli-coerenza: ogni percorso di script nominato nei documenti, in hooks.json e nella dispatch-table esiste", () => {
  const files = [...DOCS, join(ROOT, "hooks", "hooks.json"), join(ROOT, "hooks", "lib", "dispatch-table.json"), join(ROOT, "hooks", "lib", "post-dispatch-table.json")];
  const refs = pathMentions(files);
  assert.ok(refs.length >= 300, `percorsi trovati: ${refs.length}`);
  const missing = refs.filter((r) => !existsSync(join(ROOT, r.path))).map((r) => `${r.file}:${r.line} ${r.path}`);
  assert.deepEqual(missing, []);
});

// L'aiuto di uno script ("uso: …" in un template literal su più righe) non promette opzioni che il codice non legge.
// Il codice di riferimento è lo script più i moduli locali che importa (i dispatcher elencano le opzioni dei delegati);
// un'opzione nominata dopo il nome di un altro script ("compose-plan --istantanea") è di quello script.
const directImports = memo((f) => (existsSync(f)
  ? [...readFileSync(f, "utf8").matchAll(/(?:from\s+|import\s*\(\s*)["'](\.{1,2}\/[^"']+\.mjs)["']/g)].map((m) => resolve(dirname(f), m[1]))
  : []));
const acceptedByClosure = memo((file) => {
  const seen = new Set();
  const stack = [file];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f) || !existsSync(f)) continue;
    seen.add(f);
    stack.push(...directImports(f));
  }
  const accepted = new Set();
  for (const m of seen) for (const o of optionsOf(m)) accepted.add(o);
  return accepted;
});
test("cli-coerenza: le opzioni dell'aiuto di ogni script sono lette dal suo codice", () => {
  const scripts = walk(join(ROOT, "scripts"), (p) => p.endsWith(".mjs"));
  const names = new Set(scripts.map((p) => p.split(/[\\/]/).pop().replace(/\.mjs$/, "")));
  const bad = [];
  let helps = 0;
  for (const f of scripts) {
    const src = readFileSync(f, "utf8");
    const own = f.split(/[\\/]/).pop().replace(/\.mjs$/, "");
    const texts = [...src.matchAll(/`((?:[^`\\]|\\.)*)`/g)].map((m) => m[1]).filter((t) => t.includes("\n") && /\buso:/.test(t));
    if (!texts.length) continue;
    helps++;
    const accepted = acceptedByClosure(f);
    for (const t of texts) {
      const cleaned = t.replace(/\b([a-z][a-z0-9-]*)(?:\.mjs)?((?:\s+--[a-z][a-z0-9-]*)+)/g, (all, w) => (names.has(w) && w !== own ? w : all));
      for (const m of cleaned.matchAll(/--([a-z][a-z0-9-]*)/g)) if (!acceptsOption(accepted, m[1])) bad.push(`${rel(f)}: --${m[1]}`);
    }
  }
  assert.ok(helps >= 80, `aiuti trovati: ${helps}`);
  assert.deepEqual([...new Set(bad)], []);
});

test("cli-coerenza: le invocazioni suggerite dal codice (guard, script, dispatch-table) corrispondono alle CLI reali", () => {
  const invs = extractInvocations(CODE_SOURCES, { prose: true });
  assert.ok(invs.length >= 50, `invocazioni trovate: ${invs.length}`);
  const bad = [];
  for (const inv of invs) for (const p of check(inv)) bad.push(`${inv.file}:${inv.line} ${inv.script} — ${p.kind}: ${p.detail}\n    ${inv.raw.slice(0, 220)}`);
  assert.deepEqual(bad, [], `\n${bad.length} incoerenze su ${invs.length} invocazioni:\n${bad.join("\n")}`);
});
