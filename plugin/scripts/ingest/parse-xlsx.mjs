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
// CLI: node scripts/ingest/parse-xlsx.mjs --in <file.xlsx> [--id <id>] [--out <file.json>] [--json]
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
export function cellRef(ref) {
  const m = /^\$?([A-Z]+)\$?(\d+)$/i.exec(String(ref).trim());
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
const SHEETDATA_END_RE = new RegExp(`<\\/${NS}sheetData>`);
const ATTR_RE = /(?:^|\s)([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const stripTags = (s) => decodeEntities(s.replace(/<[^>]*>/g, ""));
function attrsOf(s) {
  const o = {};
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(s))) { const k = m[1].replace(/^[\w.-]+:/, ""); if (o[k] === undefined) o[k] = decodeEntities(m[2] ?? m[3]); }
  return o;
}

// stringa condivisa: il testo dei <t> (diretto o dei run <r>), senza la fonetica <rPh>
function sharedStrings(zip) {
  if (!zip.has("xl/sharedStrings.xml")) return [];
  const text = zip.text("xl/sharedStrings.xml");
  const out = [];
  SI_RE.lastIndex = 0;
  let m;
  while ((m = SI_RE.exec(text))) {
    const body = (m[1] ?? "").replace(RPH_RE, "");
    let s = "";
    T_RE.lastIndex = 0;
    let t;
    while ((t = T_RE.exec(body))) s += decodeEntities(t[1] ?? "");
    out.push(s);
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
export const LIMITS = Object.freeze({ maxCells: 5000000, maxColumns: 16384 });
const cellsError = (n, max) => new ParseError(`foglio oltre ${max} celle (${n})`, { residue: "unsupported" });

function readSheet(zip, path, strings, limits = LIMITS) {
  let text = zip.text(path);
  // sheetData si scandisce; il resto (mergeCells, dataValidations) va al DOM senza le righe
  let data = "";
  const sd = SHEETDATA_RE.exec(text);
  if (sd && !sd[1]) {
    const from = sd.index + sd[0].length;
    const em = SHEETDATA_END_RE.exec(text.slice(from));
    const to = em ? from + em.index : text.length;
    data = text.slice(from, to);
    text = text.slice(0, sd.index) + text.slice(em ? to + em[0].length : to);
  }
  const root = parseXml(text);
  const grid = [];
  let cells = 0;
  ROW_RE.lastIndex = 0;
  let rm;
  while ((rm = ROW_RE.exec(data))) {
    const r = Number(attrsOf(rm[1]).r ?? grid.length + 1) - 1;
    const content = rm[2];
    if (!content) continue;
    let nextC = 0;
    CELL_RE.lastIndex = 0;
    let cm;
    while ((cm = CELL_RE.exec(content))) {
      const a = attrsOf(cm[1]);
      const pos = (a.r ? cellRef(a.r) : null) ?? { r, c: nextC };
      nextC = pos.c + 1;
      const inner = cm[2] ?? "";
      const t = a.t;
      const vm = inner ? V_RE.exec(inner) : null;
      const v = vm ? decodeEntities(vm[1]) : null;
      let val = null;
      if (t === "s") val = v === null ? null : strings[Number(v)] ?? "";
      else if (t === "inlineStr") { const im = IS_RE.exec(inner); val = im ? stripTags(im[1]) : null; }
      else if (t === "b") val = v === null ? null : v === "1";
      else if (t === "str" || t === "e") val = v;
      else if (v !== null) { const n = Number(v); val = v !== "" && Number.isFinite(n) ? n : v; }
      if (val === null || val === "") continue;
      if (pos.c >= limits.maxColumns) continue;
      if (++cells > limits.maxCells) throw cellsError(cells, limits.maxCells);
      (grid[pos.r] ??= [])[pos.c] = typeof val === "string" ? oneLine(val) : val;
    }
  }
  const merges = find(root, "mergeCell").map((m) => rangeRef(attr(m, "ref"))).filter(Boolean);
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
  return { grid, merges, validations };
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
  const strings = sharedStrings(zip);
  const sheets = sheetTargets(zip);
  const doc = newDoc({ id, title, format: "xlsx", source, parser: "parse-xlsx" });
  doc.meta.sha256 = sha256(buffer);
  doc.meta.size = buffer.length;
  doc.meta.dated = officeMeta(zip).dated;
  for (const s of sheets) if (zip.has(s.path)) s.data = readSheet(zip, s.path, strings, limits);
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
    const body = [];
    for (let r = bodyStart; r <= last; r++) {
      const row = Array.from({ length: width }, (_, c) => { const v = cell(r, c); return v === "" ? null : v; });
      body.push(row);
    }
    const table = { headers: headers.map((h) => oneLine(h)), rows: body };
    if (headerRows > 1) table.header_rows = headerRows;
    // riga 1-based dell'intestazione nel foglio (spec 2026-10-06 §3.8: il template riparte da lì); assente = riga 1,
    // così i documenti con l'intestazione in prima riga (e i loro golden) restano identici
    if (first > 0) table.start_row = first + 1;
    sec.tables.push(table);
  });
  return finishDoc(doc);
}

export const parse = parseXlsx;
runParserCli(import.meta.url, { name: "parse-xlsx", ext: ".xlsx", parse: parseXlsx, errors: [ZipError] });
