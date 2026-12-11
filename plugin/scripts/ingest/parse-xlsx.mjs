// Parser XLSX → documento normalizzato, §19.8 (matrici di campi, matrici di test, checklist).
//
//   parseXlsx(buffer, { id, title?, source? }) → parsed-doc
//     - una sezione per foglio (path "sheet-<n>", titolo = nome del foglio), una tabella per foglio:
//       intestazione = prima riga non vuota (table.start_row = la sua riga 1-based, solo se non è la 1), righe = le
//       successive (vuote finali tolte); celle inlineStr (<is><t> o <is><r><t>) lette come le shared strings;
//     - fogli nascosti (state hidden/veryHidden) → sections[].hidden = true;
//     - convalide di cella di tipo lista → sections[].validations[] { sqref, type, values[] | source }
//       (vocabolari chiusi); le liste che puntano a un intervallo sono risolte se il foglio è nel file;
//     - celle unite: il valore è copiato in tutte le celle dell'area;
//     - intestazioni su due righe (riga 1 con celle unite orizzontali o vuote sopra una riga 2 di testo)
//       → avviso e intestazione composta "Gruppo / Colonna"; table.header_rows = 2.
// Limiti: le formule valgono il valore in cache (<v>); le date restano numeri seriali di Excel.
//
// 10/12/2026 (perf-4, punto 8a): fogli e shared strings si leggono A FLUSSO (zip.stream: inflateRaw a pezzi da 1 MB,
// mai l'XML intero in memoria) con le stesse scansioni lineari, rese sicure sui confini dei pezzi (si elaborano le righe
// complete, il resto passa al pezzo dopo; StringDecoder per i caratteri multibyte spezzati): i fogli ENEL con una voce
// oltre 64 MB (fino a 630 MB) non finiscono più nel residuo. Tetto di righe per i fogli con la voce oltre 64 MB
// (LIMITS.maxFullEntryBytes; quelli entro restano interi e identici a prima, fino a maxCells) di LIMITS.maxRows, 20.000
// righe con contenuto, intestazione compresa: sotto il tetto il foglio resta intero; oltre, si conservano le
// prime LIMITS.headRows righe (10.000) e un campione sistematico delle successive (1 riga ogni `stride`, il passo
// raddoppia quando il campione è pieno: deterministico, memoria limitata); il campione si riduce anche per restare entro
// maxCells. Il documento lo dichiara: table.rows_total (righe di dati del foglio), table.sample { method, head, stride,
// rows_kept, rows_total, coverage } e un avviso per foglio; le celle unite valgono solo nella parte iniziale intera.
// CLI: node scripts/ingest/parse-xlsx.mjs --in <file.xlsx> [--id <id>] [--out <file.json>] [--json]
import { StringDecoder } from "node:string_decoder";
import { openZip, ZipError } from "./lib/zip.mjs";
import { parseXml, kids, kid, find, textOf, attr, decodeEntities } from "./lib/xml.mjs";
import { newDoc, newSection, finishDoc, oneLine, ParseError, sha256 } from "./lib/parsed.mjs";
import { runParserCli } from "./lib/cli.mjs";
import { officeMeta } from "./lib/office.mjs";
import { posix } from "node:path";

export function colIndex(letters) {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
// pa-1 (punto 5, profilo): il caso comune (lettere ASCII poi cifre, senza $ né spazi) letto carattere per carattere, con
// gli stessi conti di colIndex; tutto il resto con la RegExp di sempre. Stesso risultato.
export function cellRef(ref) {
  const s = typeof ref === "string" ? ref : String(ref);
  const n = s.length;
  let i = 0, c = 0;
  for (; i < n; i++) { const k = s.charCodeAt(i) | 32; if (k < 97 || k > 122) break; c = c * 26 + (k - 96); }
  let j = i;
  while (j < n) { const d = s.charCodeAt(j); if (d < 48 || d > 57) break; j++; }
  if (i > 0 && j > i && j === n) return { c: c - 1, r: Number(s.slice(i)) - 1 };
  const m = /^\$?([A-Z]+)\$?(\d+)$/i.exec(s.trim());
  return m ? { c: colIndex(m[1]), r: Number(m[2]) - 1 } : null;
}
export function rangeRef(ref) {
  const [a, b] = String(ref).split(":");
  const s = cellRef(a);
  const e = b ? cellRef(b) : s;
  return s && e ? { r1: Math.min(s.r, e.r), c1: Math.min(s.c, e.c), r2: Math.max(s.r, e.r), c2: Math.max(s.c, e.c) } : null;
}

// 10/12/2026 (ciclo 1, prestazioni: due xlsx ENEL da 13,8 e 7 MB letti in 142 s, di cui 76 s nell'albero DOM di
// sheetData e 23 s di garbage collection): le righe di sheetData e le shared strings si leggono con una scansione
// lineare (RegExp, nessun nodo per cella); il resto del foglio (celle unite, convalide) con parseXml come prima.
// Prefisso di namespace facoltativo (<x:row>, <x:c>) come per i nomi locali del DOM.
const NS = "(?:[\\w.-]+:)?";
const ROW_RE = new RegExp(`<${NS}row\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/${NS}row>)`, "g");
const CELL_RE = new RegExp(`<${NS}c\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/${NS}c>)`, "g");
const V_RE = new RegExp(`<${NS}v\\b[^>]*>([\\s\\S]*?)<\\/${NS}v>`);
const IS_RE = new RegExp(`<${NS}is\\b[^>]*>([\\s\\S]*?)<\\/${NS}is>`);
const SI_RE = new RegExp(`<${NS}si\\b[^>]*?(?:\\/>|>([\\s\\S]*?)<\\/${NS}si>)`, "g");
const T_RE = new RegExp(`<${NS}t\\b[^>]*?(?:\\/>|>([\\s\\S]*?)<\\/${NS}t>)`, "g");
const RPH_RE = new RegExp(`<${NS}rPh\\b[\\s\\S]*?<\\/${NS}rPh>`, "g");
const SHEETDATA_RE = new RegExp(`<${NS}sheetData\\b[^>]*?(\\/?)>`);
const SHEETDATA_END_RE = new RegExp(`<\\/${NS}sheetData>`, "g");   // globale: si cerca da lastIndex (solo il testo nuovo)
const ATTR_RE = /(?:^|\s)([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const stripTags = (s) => decodeEntities(s.replace(/<[^>]*>/g, ""));
function attrsOf(s) {
  const o = {};
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(s))) { const k = m[1].replace(/^[\w.-]+:/, ""); if (o[k] === undefined) o[k] = decodeEntities(m[2] ?? m[3]); }
  return o;
}
// pa-1 (punto 5, profilo): di righe e celle servono solo r e t — gli stessi valori di attrsOf (prima occorrenza, prefisso
// di namespace tolto, entità decodificate) senza decodificare né spogliare gli altri attributi (s, spans, ht…)
function rtOf(s) {
  let r, t;
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(s))) {
    let k = m[1];
    if (k.includes(":")) k = k.replace(/^[\w.-]+:/, "");
    if (k === "r") { if (r === undefined) r = decodeEntities(m[2] ?? m[3]); } else if (k === "t" && t === undefined) t = decodeEntities(m[2] ?? m[3]);
  }
  return { r, t };
}

// Testo UTF-8 di una voce, a pezzi: i caratteri multibyte spezzati fra due pezzi li ricompone StringDecoder; BOM tolto.
const BOM_RE = /^﻿/;
function* entryText(zip, path, chunkBytes) {
  const dec = new StringDecoder("utf8");
  let first = true;
  const out = (s) => { if (first && s) { first = false; return s.replace(BOM_RE, ""); } return s; };
  for (const chunk of zip.stream(path, { chunkBytes })) { const s = out(dec.write(chunk)); if (s) yield s; }
  const s = out(dec.end());
  if (s) yield s;
}

// Scansione incrementale di elementi completi (RegExp globale che esige la chiusura): si elaborano le corrispondenze del
// testo accumulato e si conserva il resto dopo l'ultima (un elemento incompleto non corrisponde finché non arriva la sua
// chiusura). Stesse corrispondenze della scansione sul testo intero.
function scanComplete(re, text, onMatch) {
  re.lastIndex = 0;
  let end = 0, m;
  while ((m = re.exec(text))) { onMatch(m); end = re.lastIndex; }
  return text.slice(end);
}

// stringa condivisa: il testo dei <t> (diretto o dei run <r>), senza la fonetica <rPh>
// revisione perf-4: a flusso non vale più il tetto che dava la dimensione della voce (64 MB): tetti al numero di stringhe
// (maxSharedStrings), ai loro caratteri (maxSharedStringChars, come i 64 MB di prima) e alla stringa incompleta
// (maxPendingBytes); oltre ⇒ ParseError, il file va al residuo con motivo (una voce enorme non esaurisce la memoria)
function sharedStrings(zip, limits = LIMITS) {
  if (!zip.has("xl/sharedStrings.xml")) return [];
  const out = [];
  let chars = 0;
  const over = (what) => new ParseError(`stringhe condivise oltre ${what}: file non letto (dividerlo o esportarne la parte da ingerire)`, { residue: "unsupported" });
  const one = (m) => {
    const body = (m[1] ?? "").replace(RPH_RE, "");
    let s = "";
    T_RE.lastIndex = 0;
    let t;
    while ((t = T_RE.exec(body))) s += decodeEntities(t[1] ?? "");
    out.push(s);
    chars += s.length;
    if (out.length > limits.maxSharedStrings) throw over(`${limits.maxSharedStrings} voci`);
    if (chars > limits.maxSharedStringChars) throw over(`${limits.maxSharedStringChars} caratteri`);
  };
  let rest = "";
  for (const s of entryText(zip, "xl/sharedStrings.xml", limits.streamChunkBytes)) {
    rest = scanComplete(SI_RE, rest + s, one);
    if (rest.length > limits.maxPendingBytes) throw new ParseError(`stringa condivisa oltre ${sizeLabel(limits.maxPendingBytes)} senza chiusura (stringa enorme o XML troncato): file non letto`, { residue: "unsupported" });
  }
  return out;
}

function sheetTargets(zip) {
  const wb = parseXml(zip.text("xl/workbook.xml"));
  const rels = new Map();
  if (zip.has("xl/_rels/workbook.xml.rels")) {
    for (const r of kids(parseXml(zip.text("xl/_rels/workbook.xml.rels")), "Relationship")) {
      const target = attr(r, "Target");
      rels.set(attr(r, "Id"), target.startsWith("/") ? target.slice(1) : posix.normalize(posix.join("xl", target)));
    }
  }
  return find(wb, "sheet").map((s, i) => ({
    name: attr(s, "name") ?? `Foglio${i + 1}`,
    state: attr(s, "state") ?? "visible",
    path: rels.get(attr(s, "id")) ?? `xl/worksheets/sheet${i + 1}.xml`,
  }));
}

// Giro 1 (I5): tetto di celle (lette e dell'area della tabella) e colonne; le aree unite sono ridotte all'area usata
// (A1:XFD1048576 non si espande cella per cella). Oltre ⇒ ParseError, il file va al residuo.
// perf-4: maxRows/headRows (tetto di righe con contenuto per foglio e righe iniziali sempre conservate) e il pezzo della
// lettura a flusso (streamChunkBytes, passabile per i test sui confini); maxPrePostBytes: la parte del foglio fuori da
// sheetData (colonne, celle unite, convalide) resta in memoria per il DOM, entro questo tetto. maxFullEntryBytes: il tetto
// di righe vale solo per i fogli con la voce oltre questa dimensione (il vecchio limite della voce ZIP, 64 MB): quelli
// entro, che si leggevano già interi, restano interi e identici (oltre maxCells: campione invece del residuo).
// maxPendingBytes (revisione perf-4): un elemento incompleto in attesa della chiusura nella lettura a flusso (una riga di
// sheetData, una stringa condivisa) non supera questa dimensione in caratteri; oltre, il file va al residuo.
export const LIMITS = Object.freeze({ maxCells: 5000000, maxColumns: 16384, maxRows: 20000, headRows: 10000, maxFullEntryBytes: 64 * 1024 * 1024, streamChunkBytes: 1024 * 1024, maxPrePostBytes: 64 * 1024 * 1024,
  maxPendingBytes: 16 * 1024 * 1024, maxSharedStrings: 2000000, maxSharedStringChars: 64 * 1024 * 1024 });
const cellsError = (n, max) => new ParseError(`foglio oltre ${max} celle (${n})`, { residue: "unsupported" });
const sizeLabel = (n) => (n >= 1048576 ? `${Math.round(n / 1048576)} MB` : `${Math.round(n / 1024)} KB`);

const HAS_VALUE_RE = new RegExp(`<${NS}v\\b[^>]*>(?!<)|<${NS}is\\b`);
const unslice = (s) => (s.length > 12 ? (s + " ").slice(0, -1) : s);
// valore di una cella (<c> con attributi `a` e contenuto `inner`) come nella lettura di sempre; null = cella vuota
function cellValue(a, inner, strings) {
  const t = a.t;
  const vm = inner ? V_RE.exec(inner) : null;
  const v = vm ? decodeEntities(vm[1]) : null;
  if (t === "s") return v === null ? null : strings[Number(v)] ?? "";
  if (t === "inlineStr") { const im = IS_RE.exec(inner); return im ? stripTags(im[1]) : null; }
  if (t === "b") return v === null ? null : v === "1";
  if (t === "str" || t === "e") return v;
  if (v !== null) { const n = Number(v); return v !== "" && Number.isFinite(n) ? n : v; }
  return null;
}

// pa-1 (punto 5, profilo): oneLine (cinque passate con RegExp) lascia invariata una stringa senza caratteri di controllo
// né spazi bianchi da normalizzare (diversi dallo spazio, doppi, in testa o in coda: l'insieme di \s e di trim): la si
// restituisce subito. Per le stringhe condivise, che si ripetono in molte celle per costruzione, il valore si calcola
// una volta sola per cartella. Stesso valore di oneLine (funzione pura), stessa uscita.
const NEEDS_LINE_RE = /[\u0000-\u001F\u007F\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]|^ | $| {2}/;
const oneLineFast = (s) => (NEEDS_LINE_RE.test(s) ? oneLine(s) : s);
function sharedOneLine() {
  const memo = new Map();
  return (s) => { let o = memo.get(s); if (o === undefined) { o = oneLineFast(s); memo.set(s, o); } return o; };
}

function readSheet(zip, path, strings, limits = LIMITS, oneShared = sharedOneLine()) {
  const grid = [];
  let cells = 0;
  // campionamento (perf-4): righe con contenuto contate; oltre maxRows (o oltre maxCells dopo le righe iniziali) le righe
  // dopo headRows passano al campione `tail` (passo `stride` che raddoppia), la griglia resta quella delle righe iniziali
  const maxRows = (zip.size(path) ?? 0) > limits.maxFullEntryBytes ? limits.maxRows : Infinity;
  const headRows = Math.max(1, Math.min(limits.headRows, maxRows));
  const capRows = Math.max(0, maxRows - headRows);
  let contentRows = 0;
  const rowsIdx = [];
  let sampling = false, headMax = -1, headCells = 0, headWidth = 0, width = 0, stride = 1, tailCells = 0, closed = false;
  let tail = [];
  const overLimits = () => tail.length > capRows || headCells + tailCells > limits.maxCells || (headMax + 1 + tail.length) * width > limits.maxCells;
  // revisione perf-4: la riga t = 0 sopravvive a ogni passo (0 % stride = 0), quindi il raddoppio si ferma quando il passo
  // supera l'ultima riga del campione; se nemmeno quella rientra il campione si chiude (closed: restano le prime righe) e
  // se non rientra neppure la sola testa (troppo larga o troppe celle) il foglio va al residuo, come per l'area usata
  const enforce = () => {
    while (tail.length && overLimits()) {
      if (stride > tail[tail.length - 1].t) { tail = []; tailCells = 0; width = headWidth; closed = true; break; }
      stride *= 2;
      tail = tail.filter((x) => x.t % stride === 0);
      tailCells = tail.reduce((a, x) => a + x.n, 0);
      width = tail.reduce((a, x) => Math.max(a, x.row.length), headWidth);
    }
    if (!tail.length && overLimits()) throw cellsError(Math.max(headCells, (headMax + 1) * width), limits.maxCells);
  };
  const startSampling = () => {
    sampling = true;
    headMax = Math.max(-1, ...rowsIdx.slice(0, headRows).filter(Number.isFinite));
    for (let k = headRows; k < rowsIdx.length; k++) {
      const ri = rowsIdx[k];
      if (!(ri > headMax)) continue;   // righe fuori ordine nella parte iniziale: restano dove sono
      const row = grid[ri];
      if (row) { const n = row.filter((v) => v !== undefined).length; tail.push({ t: k - headRows, row, n }); tailCells += n; width = Math.max(width, row.length); delete grid[ri]; }
    }
    if (grid.length > headMax + 1) grid.length = headMax + 1;
    for (const row of grid) if (row) { headCells += row.filter((v) => v !== undefined).length; headWidth = Math.max(headWidth, row.length); }
    width = Math.max(width, headWidth);
    rowsIdx.length = 0;
    enforce();
  };
  const onRow = (rowAttrs, content) => {
    if (sampling) {
      if (!content || !HAS_VALUE_RE.test(content)) return;
      const t = contentRows++ - headRows;
      if (closed || t % stride) return;
      const row = [];
      let n = 0, nextC = 0;
      CELL_RE.lastIndex = 0;
      let cm;
      while ((cm = CELL_RE.exec(content))) {
        const a = rtOf(cm[1]);
        const c = (a.r ? cellRef(a.r)?.c : null) ?? nextC;
        nextC = c + 1;
        const val = cellValue(a, cm[2] ?? "", strings);
        if (val === null || val === "" || c >= limits.maxColumns) continue;
        // copia del testo: una sottostringa del pezzo letto lo terrebbe vivo (1 MB per riga campionata in tutto il foglio);
        // le stringhe condivise non vengono dal pezzo
        row[c] = typeof val === "string" ? (a.t === "s" ? oneShared(val) : unslice(oneLineFast(val))) : val;
        n++;
      }
      if (!n) return;
      tail.push({ t, row, n });
      tailCells += n;
      width = Math.max(width, row.length);
      enforce();
      return;
    }
    const r = Number(rtOf(rowAttrs).r ?? grid.length + 1) - 1;
    if (!content) return;
    // contano le righe con almeno un valore: le righe di sole celle formattate (<c r="A5" s="3"/>, a volte un milione
    // in fondo al foglio) non fanno scattare il campione né entrano nelle righe dichiarate
    if (HAS_VALUE_RE.test(content)) { contentRows++; rowsIdx.push(r); }
    let nextC = 0, over = false;
    CELL_RE.lastIndex = 0;
    let cm;
    while ((cm = CELL_RE.exec(content))) {
      const a = rtOf(cm[1]);
      const pos = (a.r ? cellRef(a.r) : null) ?? { r, c: nextC };
      nextC = pos.c + 1;
      const val = cellValue(a, cm[2] ?? "", strings);
      if (val === null || val === "") continue;
      if (pos.c >= limits.maxColumns) continue;
      if (++cells > limits.maxCells) { if (contentRows <= headRows) throw cellsError(cells, limits.maxCells); over = true; }
      (grid[pos.r] ??= [])[pos.c] = typeof val === "string" ? (a.t === "s" ? oneShared(val) : oneLineFast(val)) : val;
    }
    if (over || contentRows > maxRows) startSampling();
  };
  // lettura a flusso: prima di sheetData (pre), le righe complete di sheetData, dopo sheetData (post) — pre + post al DOM
  // (celle unite, convalide) come prima, senza le righe
  let pre = "", post = "", buf = "", state = 0, postDropped = false;   // 0 prima, 1 dentro, 2 dopo sheetData
  const scanRows = (text) => scanComplete(ROW_RE, text, (m) => onRow(m[1], m[2]));
  const keepPost = (s) => { if (postDropped) return; post += s; if (pre.length + post.length > limits.maxPrePostBytes) { postDropped = true; post = ""; } };
  for (const s of entryText(zip, path, limits.streamChunkBytes)) {
    if (state === 0) {
      const from = Math.max(0, pre.length - 256);
      pre += s;
      SHEETDATA_RE.lastIndex = 0;
      const sd = SHEETDATA_RE.exec(pre.slice(from));
      if (!sd) { if (pre.length > limits.maxPrePostBytes) throw new ParseError(`foglio senza sheetData nei primi ${limits.maxPrePostBytes} byte`, { residue: "unsupported" }); continue; }
      const at = from + sd.index;
      const rest = pre.slice(at + sd[0].length);
      if (sd[1]) { keepPost(pre.slice(at)); pre = pre.slice(0, at); state = 2; continue; }   // <sheetData/>: resta nel DOM come prima
      pre = pre.slice(0, at);
      state = 1;
      buf = rest;
    } else if (state === 1) buf += s;
    else { keepPost(s); continue; }
    // revisione perf-4: la chiusura di sheetData si cerca solo nel testo nuovo (più 1 KB per un tag spezzato fra due pezzi),
    // non in tutto buf a ogni pezzo; la riga incompleta che resta in buf ha un tetto (maxPendingBytes): una riga senza
    // chiusura o enorme cresceva fino all'intera voce, riscandita da capo a ogni pezzo (tempo quadratico)
    // pa-1 (punto 5, profilo): la RegExp tenta a ogni «</» del testo; ogni sua corrispondenza contiene «sheetData>», che si
    // cerca prima con indexOf dallo stesso punto: se manca, la RegExp non può corrispondere (stesso risultato, null)
    const endFrom = Math.max(0, buf.length - s.length - 1024);
    SHEETDATA_END_RE.lastIndex = endFrom;
    const em = buf.indexOf("sheetData>", endFrom) < 0 ? null : SHEETDATA_END_RE.exec(buf);
    if (em) { scanRows(buf.slice(0, em.index)); keepPost(buf.slice(em.index + em[0].length)); buf = ""; state = 2; } else {
      buf = scanRows(buf);
      if (buf.length > limits.maxPendingBytes) throw new ParseError(`riga del foglio oltre ${sizeLabel(limits.maxPendingBytes)} senza chiusura (riga enorme o XML troncato): foglio non letto`, { residue: "unsupported" });
    }
  }
  if (state === 1) scanRows(buf);   // sheetData senza chiusura: le righe fino alla fine, come prima
  const root = parseXml(pre + post);
  if (sampling) { const base = headMax + 1; tail.forEach((x, k) => { grid[base + k] = x.row; }); }
  let merges = find(root, "mergeCell").map((m) => rangeRef(attr(m, "ref"))).filter(Boolean);
  // con il campione le celle unite valgono solo nella parte iniziale (le righe campionate non sono più alla loro posizione)
  if (sampling) merges = merges.filter((m) => m.r1 <= headMax).map((m) => ({ ...m, r2: Math.min(m.r2, headMax) }));
  const usedRows = grid.length;
  const usedCols = Math.min(limits.maxColumns, grid.reduce((a, r) => Math.max(a, r?.length ?? 0), 0));
  if (usedRows * usedCols > limits.maxCells) throw cellsError(usedRows * usedCols, limits.maxCells);   // area usata (celle lontane)
  for (const m of merges) {
    const v = grid[m.r1]?.[m.c1] ?? null;
    if (v === null || v === undefined) continue;
    const r2 = Math.min(m.r2, usedRows - 1), c2 = Math.min(m.c2, usedCols - 1);
    if ((r2 - m.r1 + 1) * (c2 - m.c1 + 1) + cells > limits.maxCells) throw cellsError((r2 - m.r1 + 1) * (c2 - m.c1 + 1) + cells, limits.maxCells);
    for (let r = m.r1; r <= r2; r++) for (let c = m.c1; c <= c2; c++) if (!(r === m.r1 && c === m.c1)) (grid[r] ??= [])[c] = v;
  }
  const validations = find(root, "dataValidation").map((dv) => ({
    sqref: attr(dv, "sqref") ?? "",
    type: attr(dv, "type") ?? "any",
    formula: textOf(kid(dv, "formula1")).trim(),
  }));
  // x14:dataValidation (liste da altri fogli) con xm:sqref e xm:f
  for (const dv of find(root, "dataValidation").filter((d) => kid(d, "sqref"))) {
    const v = validations.find((x) => x.sqref === "" && x.formula === textOf(kid(dv, "formula1")).trim());
    if (v) v.sqref = textOf(kid(dv, "sqref")).trim();
  }
  const sample = sampling ? { headMax, stride: closed ? null : stride, contentRows, dropped: contentRows - Math.min(contentRows, headRows) - tail.length } : null;
  return { grid, merges, validations, sample };
}

const isBlank = (v) => v === null || v === undefined || (typeof v === "string" && !v.trim());

function listValues(formula, sheets) {
  if (!formula) return { values: [], source: null };
  const q = /^"(.*)"$/s.exec(formula);
  if (q) return { values: q[1].split(",").map((x) => x.trim()).filter(Boolean), source: null };
  const m = /^(?:'?([^'!]+)'?!)?(\$?[A-Z]+\$?\d+(?::\$?[A-Z]+\$?\d+)?)$/i.exec(formula.replace(/^=/, ""));
  if (m) {
    const sheet = m[1] ? sheets.find((s) => s.name === m[1]) : null;
    const rg = rangeRef(m[2]);
    if (sheet?.data && rg) {
      const values = [];
      for (let r = rg.r1; r <= rg.r2; r++) for (let c = rg.c1; c <= rg.c2; c++) { const v = sheet.data.grid[r]?.[c]; if (!isBlank(v)) values.push(String(v)); }
      return { values, source: formula };
    }
  }
  return { values: [], source: formula };
}

// ZipError in qualunque lettura (archivio ostile, voce troncata) ⇒ ParseError: il file va al residuo con il motivo.
export function parseXlsx(buffer, opts = {}) {
  try { return parseXlsxInner(buffer, opts); } catch (e) {
    if (e instanceof ZipError) throw new ParseError(`archivio ZIP rifiutato: ${e.message}`, { residue: "unsupported" });
    throw e;
  }
}

function parseXlsxInner(buffer, { id, title, source = null, limits: lim = {} } = {}) {
  const limits = { ...LIMITS, ...lim };
  let zip;
  try { zip = openZip(buffer); } catch (e) { throw new ParseError(`archivio ZIP rifiutato: ${e.message}`, { residue: "unsupported" }); }
  if (!zip.has("xl/workbook.xml")) throw new ParseError("XLSX senza xl/workbook.xml", { residue: "unsupported" });
  const strings = sharedStrings(zip, limits);
  const sheets = sheetTargets(zip);
  const doc = newDoc({ id, title, format: "xlsx", source, parser: "parse-xlsx" });
  doc.meta.sha256 = sha256(buffer);
  doc.meta.size = buffer.length;
  doc.meta.dated = officeMeta(zip).dated;
  const oneShared = sharedOneLine();
  for (const s of sheets) if (zip.has(s.path)) s.data = readSheet(zip, s.path, strings, limits, oneShared);
  sheets.forEach((s, i) => {
    const sec = newSection({ path: `sheet-${i + 1}`, title: s.name, level: 1 });
    if (s.state !== "visible") sec.hidden = true;
    doc.sections.push(sec);
    if (!s.data) { doc.warnings.push(`foglio ${s.name}: parte del file assente`); return; }
    const { grid, merges, validations } = s.data;
    const lists = validations.filter((v) => v.type === "list").map((v) => ({ sqref: v.sqref, type: "list", ...listValues(v.formula, sheets) }));
    if (lists.length) sec.validations = lists;
    const rows = [];
    for (let r = 0; r < grid.length; r++) rows[r] = grid[r] ?? [];
    const first = rows.findIndex((r) => r && r.some((v) => !isBlank(v)));
    if (first < 0) return;
    let last = rows.length - 1;
    while (last > first && !rows[last].some((v) => !isBlank(v))) last--;
    const width = Math.max(...rows.slice(first, last + 1).map((r) => r.length));
    if ((last - first + 1) * width > limits.maxCells) throw cellsError((last - first + 1) * width, limits.maxCells);
    const cell = (r, c) => (isBlank(rows[r]?.[c]) ? "" : rows[r][c]);
    let headers = Array.from({ length: width }, (_, c) => String(cell(first, c)));
    let bodyStart = first + 1;
    let headerRows = 1;
    // Intestazione su due righe: la riga 1 ha celle unite orizzontali (o vuoti) e la riga 2 è tutta testo
    const next = first + 1 <= last ? Array.from({ length: width }, (_, c) => cell(first + 1, c)) : null;
    const hMerge = merges.some((m) => m.r1 === first && m.r2 === first && m.c2 > m.c1);
    const nextAllText = next && next.filter((v) => v !== "").length >= Math.max(2, Math.ceil(width / 2)) && next.every((v) => v === "" || typeof v === "string");
    const gaps = headers.filter((h) => h === "").length;
    if (next && nextAllText && (hMerge || (gaps > 0 && gaps < width))) {
      doc.warnings.push(`foglio ${s.name}: intestazione su due righe, composta come "gruppo / colonna"`);
      headers = headers.map((h, c) => { const lo = String(next[c] ?? ""); return h && lo && h !== lo ? `${h} / ${lo}` : h || lo; });
      bodyStart = first + 2;
      headerRows = 2;
    }
    // pa-1 (punto 5, profilo): un ciclo per riga invece di Array.from con cell() per cella; stesso valore (vuoto ⇒ null)
    const body = [];
    for (let r = bodyStart; r <= last; r++) {
      const src = rows[r], row = new Array(width);
      for (let c = 0; c < width; c++) { const v = src[c]; row[c] = isBlank(v) ? null : v; }
      body.push(row);
    }
    const table = { headers: headers.map((h) => oneLine(h)), rows: body };
    if (headerRows > 1) table.header_rows = headerRows;
    // riga 1-based dell'intestazione nel foglio (spec 2026-10-06 §3.8: il template riparte da lì); assente = riga 1,
    // così i documenti con l'intestazione in prima riga (e i loro golden) restano identici
    if (first > 0) table.start_row = first + 1;
    // perf-4: foglio campionato ⇒ righe di dati del foglio, campione e copertura dichiarati (e un avviso per foglio)
    const sm = s.data.sample;
    if (sm) {
      const head = Math.max(0, Math.min(last, sm.headMax) - bodyStart + 1);
      const total = body.length + sm.dropped;
      const coverage = total ? Math.round((body.length / total) * 10000) / 10000 : 1;
      table.rows_total = total;
      const pct = `${(coverage * 100).toFixed(1).replace(".", ",")}%`;
      if (sm.stride === null) {   // campione chiuso: nessuna riga successiva rientra nei tetti
        table.sample = { method: "solo le prime righe", head, rows_kept: body.length, rows_total: total, coverage };
        doc.warnings.push(`foglio ${s.name}: ${total} righe di dati, conservate ${body.length} (solo le prime ${head}: il campione delle successive non rientra nei tetti di righe e celle): copertura ${pct}`);
      } else {
        table.sample = { method: "prime righe + campione sistematico", head, stride: sm.stride, rows_kept: body.length, rows_total: total, coverage };
        doc.warnings.push(`foglio ${s.name}: ${total} righe di dati, conservate ${body.length} (le prime ${head} e un campione di 1 riga ogni ${sm.stride} delle successive): copertura ${pct}`);
      }
    }
    sec.tables.push(table);
  });
  return finishDoc(doc);
}

export const parse = parseXlsx;
// solo per i test (equivalenza delle scorciatoie del punto 5 pa-1 con le funzioni di sempre)
export const _internals = Object.freeze({ attrsOf, rtOf, oneLineFast });
runParserCli(import.meta.url, { name: "parse-xlsx", ext: ".xlsx", parse: parseXlsx, errors: [ZipError] });
