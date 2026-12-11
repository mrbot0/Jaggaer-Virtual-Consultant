// Parser DOCX → documento normalizzato (schemas/parsed-doc.schema.json), §19.8.
//
//   parseDocx(buffer, { id, title?, source? }) → parsed-doc
//     - paragrafi con livelli di titolo dagli stili (Heading1..n, Titolo1..n, "heading 1", outlineLvl);
//       ogni titolo apre una sezione (path "1", "1.2", … dalla numerazione dei livelli);
//     - tabelle w:tbl con la prima riga come intestazione; tabelle annidate appiattite nel testo della cella
//       (avviso); testo nelle caselle (w:txbxContent) come paragrafi in coda al paragrafo (avviso);
//     - revisioni tracciate w:ins / w:del (autore, data, testo) → sections[].revisions[]; il testo del paragrafo
//       è lo stato corrente (inserimenti sì, cancellazioni no);
//     - commenti (word/comments.xml) ancorati alla sezione dove compare il riferimento → sections[].comments[];
//     - figure (w:drawing, w:pict) con la didascalia vicina ("Figura n", "Figure n", stile Caption/Didascalia);
//     - pagina approssimata dai salti renderizzati (w:lastRenderedPageBreak, w:br type=page);
//     - indice (pa-2, punto 1): le voci di sommario e di indice delle figure non sono contenuto — paragrafi con gli stili
//       "toc n"/"Sommario n"/"table of figures", dentro un campo TOC chiuso (fldChar begin … instrText "TOC …" … end) o
//       dentro il controllo di contenuto "Table of Contents", e le righe "titolo ..... 3" di un indice scritto a mano dopo
//       un titolo "Indice"/"Sommario"; il titolo dell'indice (stile TOC Heading, o "Sommario", "Indice delle figure"… seguito
//       da voci) non apre una sezione. Le voci vanno in meta.toc (con un avviso), mai in paragraphs: prima "1. Introduzione
//       3", "2. Processo 4" diventavano un'unità `procedura` e "Indice delle figure" in stile Titolo 1 inghiottiva il
//       documento (ENEL). Un titolo vero (stile di titolo, testo che non è il nome di un indice) resta un titolo.
// CLI: node scripts/ingest/parse-docx.mjs --in <file.docx> [--id <id>] [--out <file.json>] [--json]
import { openZip, ZipError } from "./lib/zip.mjs";
import { parseXml, local, kids, kid, attr, textOf } from "./lib/xml.mjs";

// Come find di lib/xml.mjs, ma salta i rami mc:Fallback (duplicati di mc:Choice).
function find(node, name, out = []) {
  for (const c of node?.children ?? []) {
    if (typeof c !== "object") continue;
    const n = local(c.name);
    if (n === "Fallback") continue;
    if (n === name) out.push(c);
    find(c, name, out);
  }
  return out;
}
import { newDoc, newSection, finishDoc, oneLine, ParseError, sha256 } from "./lib/parsed.mjs";
import { runParserCli } from "./lib/cli.mjs";
import { officeMeta } from "./lib/office.mjs";

const HEADING_NAME = /^(?:heading|titolo|berschrift|titre|t[ií]tulo)\s*([1-9])$/i;
// Stili dell'indice, sul nome (inglese anche in Word italiano: "toc 1", "table of figures", "TOC Heading") e sull'id
// (localizzato, senza spazi: "Sommario1", "Indicedellefigure", "Titolosommario"). "index n"/"Indice n" = indice analitico.
const TOC_ENTRY_STYLE = /^(?:toc|sommario|indice|index|inhaltsverzeichnis|verzeichnis|table\s*des\s*mati[eè]res)\s*[1-9]$/i;
const TOF_STYLE = /^(?:table\s*of\s*(?:figures|authorities)|indice\s*delle\s*figure|abbildungsverzeichnis|table\s*des\s*illustrations)$/i;
const TOC_TITLE_STYLE = /^(?:toc\s*heading|titolo\s*sommario|inhaltsverzeichnis\s*(?:ü|ue)?berschrift|en-?t[eê]te\s*de\s*table\s*des\s*mati[eè]res)$/i;
// Il nome di un indice come testo del suo titolo (intero, ":" finale ammesso): "Sommario", "Indice delle figure", "Contents"…
export const INDEX_TITLE = /^(?:sommario|indice(?:\s+(?:generale|dei\s+contenuti|delle\s+(?:figure|tabelle|illustrazioni)|analitico))?|contenuti|table\s+of\s+contents|contents|index|list\s+of\s+(?:figures|tables)|table\s+of\s+figures|inhaltsverzeichnis|inhalt|abbildungsverzeichnis|tabellenverzeichnis|table\s+des\s+mati[eè]res|[ií]ndice(?:\s+general)?|tabla\s+de\s+contenidos?|contenido)\s*:?$/i;
// Voce di un indice scritto a mano: tabulazione o puntini di guida, poi il numero di pagina in fondo.
// 11/12/2026 (revisione di sicurezza, pa-2): applicata a tutto il paragrafo, una fila di 200k puntini senza numero finale
// costava O(n²) passi di backtracking (\.{4,} riprovato da ogni posizione). Ora la regex guarda solo la coda del paragrafo
// (puntini e numero di pagina stanno in fondo) e un paragrafo più lungo di una riga non è mai una voce d'indice.
const MANUAL_TOC_ENTRY = /(?:\t|\.{4,}|…{2,}|_{4,})\s*\d{1,4}\s*$/;
const MANUAL_TAIL = 80;
const MAX_TOC_ENTRY_CHARS = 400;
const isManualEntry = (raw) => raw.length <= MAX_TOC_ENTRY_CHARS && MANUAL_TOC_ENTRY.test(raw.trimEnd().slice(-MANUAL_TAIL));
const MAX_TOC_ENTRIES = 500;   // meta.toc: le prime 500 voci (un indice analitico può averne migliaia); l'avviso le conta tutte
// Tetti del riconoscimento per campo (revisione di sicurezza): profondità dei campi aperti e campi in tutto il documento;
// oltre, il riconoscimento dai campi TOC si disattiva con un avviso (restano stili e controlli di contenuto).
const MAX_FIELD_DEPTH = 64;
const MAX_FIELDS = 50000;
const MAX_INSTR = 256;   // del codice di campo basta l'inizio («TOC \o …»)

function styleMap(zip) {
  const map = new Map();
  if (!zip.has("word/styles.xml")) return map;
  const root = parseXml(zip.text("word/styles.xml"));
  for (const s of kids(root, "style")) {
    const id = attr(s, "styleId");
    const name = attr(kid(s, "name"), "val") ?? "";
    const outline = attr(kid(kid(s, "pPr"), "outlineLvl"), "val");
    let level = null;
    const m = HEADING_NAME.exec(name.replace(/\s+/g, " ").trim()) ?? HEADING_NAME.exec(String(id ?? ""));
    if (m) level = Number(m[1]);
    else if (outline !== undefined && /^[0-8]$/.test(outline) && /head|titol/i.test(`${name} ${id}`)) level = Number(outline) + 1;
    const caption = /^(caption|didascalia|beschriftung|l[ée]gende)$/i.test(name) || /^(caption|didascalia)$/i.test(String(id));
    const title = /^(title|titolo documento|titolo)$/i.test(name) && !level;
    const names = [name.replace(/\s+/g, " ").trim(), String(id ?? "")];
    const toc = names.some((x) => TOC_ENTRY_STYLE.test(x) || TOF_STYLE.test(x));
    // "TOC Heading" ha spesso outlineLvl 0 (deriva da Titolo 1): è il titolo dell'indice, non una sezione
    const tocTitle = names.some((x) => TOC_TITLE_STYLE.test(x));
    if (toc || tocTitle) level = null;
    map.set(id, { name, level, caption, title, toc, tocTitle });
  }
  return map;
}

// Paragrafi dentro un campo TOC (fldChar begin … instrText "TOC …" … end, anche su più paragrafi; w:fldSimple con
// instr TOC). Solo i campi CHIUSI contano: un campo senza fine (documento rovinato) estenderebbe l'indice a tutto il
// resto del documento.
// 11/12/2026 (revisione di sicurezza, pa-2): per ogni paragrafo si copiava lo stack dei campi aperti (O(campi × paragrafi)
// con molti begin senza fine). Ora una pila dei soli campi TOC aperti e, per paragrafo, al più tre riferimenti (TOC aperto
// all'inizio, il primo che diventa TOC dentro il paragrafo, TOC aperto alla fine); tetti a profondità e numero dei campi.
// → { paragraphs: Set dei paragrafi in un campo TOC chiuso, overflow: null | motivo del tetto superato }
function tocFieldParagraphs(body) {
  const stack = [];
  const tocOpen = [];
  const marks = new Map();
  const TOC_RE = /^\s*TOC\b/i;
  let cur = null;
  let fields = 0;
  let overflow = null;
  const visit = (node) => {
    for (const c of node?.children ?? []) {
      if (overflow) return;
      if (typeof c !== "object") continue;
      const n = local(c.name);
      if (n === "Fallback") continue;
      if (n === "p") {
        const outer = cur;
        cur = { start: tocOpen.at(-1) ?? null, within: null, simple: false };
        visit(c);
        const refs = [cur.start, cur.within, tocOpen.at(-1) ?? null].filter(Boolean);
        if (refs.length || cur.simple) marks.set(c, { refs, simple: cur.simple });
        cur = outer;
        continue;
      }
      if (n === "fldChar") {
        const t = attr(c, "fldCharType");
        if (t === "begin") {
          if (stack.length >= MAX_FIELD_DEPTH) { overflow = `più di ${MAX_FIELD_DEPTH} campi annidati aperti`; return; }
          if (++fields > MAX_FIELDS) { overflow = `più di ${MAX_FIELDS} campi`; return; }
          stack.push({ instr: "", toc: false, closed: false });
        } else if (t === "end") {
          const f = stack.pop();
          if (f) { f.closed = true; if (f.toc && tocOpen.at(-1) === f) tocOpen.pop(); }
        }
        continue;
      }
      if (n === "instrText") {
        const top = stack.at(-1);
        if (top && !top.toc && top.instr.length < MAX_INSTR) {
          top.instr += textOf(c).slice(0, MAX_INSTR);
          if (TOC_RE.test(top.instr)) { top.toc = true; tocOpen.push(top); if (cur && !cur.within) cur.within = top; }
        }
        continue;
      }
      if (n === "fldSimple" && cur && TOC_RE.test(attr(c, "instr") ?? "")) cur.simple = true;
      visit(c);
    }
  };
  visit(body);
  const paragraphs = new Set();
  if (!overflow) for (const [p, m] of marks) if (m.simple || m.refs.some((f) => f.closed)) paragraphs.add(p);
  return { paragraphs, overflow };
}

function comments(zip) {
  const out = new Map();
  if (!zip.has("word/comments.xml")) return out;
  const root = parseXml(zip.text("word/comments.xml"));
  for (const c of kids(root, "comment")) {
    const text = oneLine(kids(c, "p").map((p) => runText(p, { deleted: false })).join(" "));
    out.set(attr(c, "id"), { id: attr(c, "id") ?? null, author: attr(c, "author") ?? null, date: attr(c, "date") ?? null, text });
  }
  return out;
}

// Testo di un nodo di paragrafo: w:t, tabulazioni, a capo; salta w:delText (stato corrente), mc:Fallback
// (duplicato di mc:Choice) e le caselle di testo (raccolte a parte).
function runText(node, ctx) {
  let out = "";
  for (const c of node.children) {
    if (typeof c === "string") continue;
    const n = local(c.name);
    if (n === "t") out += c.children.filter((x) => typeof x === "string").join("");
    else if (n === "delText") { if (ctx.deleted) out += c.children.filter((x) => typeof x === "string").join(""); }
    else if (n === "tab") out += "\t";
    else if (n === "br" || n === "cr") out += attr(c, "type") === "page" ? " " : "\n";
    else if (n === "Fallback" || n === "txbxContent" || n === "instrText" || (n === "del" && !ctx.deleted)) continue;
    else out += runText(c, ctx);
  }
  return out;
}

// ZipError in qualunque lettura (archivio ostile, voce troncata) ⇒ ParseError: il file va al residuo con il motivo.
export function parseDocx(buffer, opts = {}) {
  try { return parseDocxInner(buffer, opts); } catch (e) {
    if (e instanceof ZipError) throw new ParseError(`archivio ZIP rifiutato: ${e.message}`, { residue: "unsupported" });
    throw e;
  }
}

function parseDocxInner(buffer, { id, title, source = null } = {}) {
  let zip;
  try { zip = openZip(buffer); } catch (e) { throw new ParseError(`archivio ZIP rifiutato: ${e.message}`, { residue: "unsupported" }); }
  if (!zip.has("word/document.xml")) throw new ParseError("DOCX senza word/document.xml", { residue: "unsupported" });
  const styles = styleMap(zip);
  const cmts = comments(zip);
  const body = kid(parseXml(zip.text("word/document.xml")), "body");
  const doc = newDoc({ id, title, format: "docx", source, parser: "parse-docx" });
  doc.meta.sha256 = sha256(buffer);
  doc.meta.size = buffer.length;
  doc.meta.dated = officeMeta(zip).dated;
  const counters = [];
  let page = 1;
  let docTitle = null;
  let sec = newSection({ path: "0", title: title ?? id, level: 1, page: 1 });
  doc.sections.push(sec);
  let lastFigure = null;
  const warn = (w) => { if (!doc.warnings.includes(w)) doc.warnings.push(w); };

  const paragraphInfo = (p) => {
    const pPr = kid(p, "pPr");
    const styleId = attr(kid(pPr, "pStyle"), "val");
    const st = styles.get(styleId) ?? { level: null };
    let level = st.level;
    const ol = attr(kid(pPr, "outlineLvl"), "val");
    if (!level && !st.toc && !st.tocTitle && ol !== undefined && /^[0-8]$/.test(ol)) level = Number(ol) + 1;
    const numbered = !!kid(pPr, "numPr");
    return { level, caption: !!st.caption, title: !!st.title, numbered, style: st.name ?? styleId ?? null, toc: !!st.toc, tocTitle: !!st.tocTitle };
  };

  const collectRevisions = (p) => {
    for (const ins of find(p, "ins")) {
      const text = oneLine(runText(ins, { deleted: false }));
      if (text) (sec.revisions ??= []).push({ kind: "insert", author: attr(ins, "author") ?? null, date: attr(ins, "date") ?? null, text });
    }
    for (const del of find(p, "del")) {
      const text = oneLine(runText(del, { deleted: true }));
      if (text) (sec.revisions ??= []).push({ kind: "delete", author: attr(del, "author") ?? null, date: attr(del, "date") ?? null, text });
    }
    for (const ref of find(p, "commentReference")) {
      const c = cmts.get(attr(ref, "id"));
      if (c && !(sec.comments ?? []).some((x) => x.id === c.id)) (sec.comments ??= []).push(c);
    }
  };

  const pageBreaks = (node) => find(node, "lastRenderedPageBreak").length + find(node, "br").filter((b) => attr(b, "type") === "page").length;

  const handleParagraph = (p) => {
    page += pageBreaks(p);
    const info = paragraphInfo(p);
    const text = oneLine(runText(p, { deleted: false }));
    // figure: disegni che non sono caselle di testo
    const drawings = [...find(p, "drawing"), ...find(p, "pict")].filter((d) => !find(d, "txbxContent").length).length;
    const boxes = find(p, "txbxContent");
    if (info.level && text) {
      const lvl = Math.min(info.level, 9);
      counters.length = lvl;
      for (let i = 0; i < lvl; i++) counters[i] = counters[i] ?? 0;
      counters[lvl - 1] += 1;
      sec = newSection({ path: counters.join("."), title: text, level: lvl, page });
      doc.sections.push(sec);
      collectRevisions(p);
      return;
    }
    if (info.title && text) { if (!docTitle) docTitle = text; collectRevisions(p); return; }
    collectRevisions(p);
    for (let i = 0; i < drawings; i++) { lastFigure = { ref: `fig-${doc.sections.reduce((a, s) => a + s.figures.length, 0) + 1}`, page }; sec.figures.push(lastFigure); }
    if (text) {
      if (info.caption || /^(figura|figure|fig\.|abbildung|illustrazione)\s*\d+/i.test(text)) {
        const target = lastFigure && sec.figures.includes(lastFigure) && !lastFigure.caption ? lastFigure : null;
        if (target) target.caption = text; else sec.paragraphs.push(text);
      } else sec.paragraphs.push(info.numbered && !/^\s*(\d+[.)]|[a-z][.)]|[-•*])\s/.test(text) ? `${numberFor(p)} ${text}` : text);
    }
    if (boxes.length) {
      warn("testo in caselle di testo: estratto come paragrafi (ordine di lettura approssimato)");
      for (const b of boxes) for (const bp of kids(b, "p")) { const t = oneLine(runText(bp, { deleted: false })); if (t) sec.paragraphs.push(t); }
    }
  };

  // numerazione automatica: "n." per lista, azzerata a ogni titolo o paragrafo non numerato
  let listCounter = 0;
  let lastWasNumbered = false;
  const numberFor = () => { listCounter = lastWasNumbered ? listCounter + 1 : 1; return `${listCounter}.`; };

  const cellText = (tc) => {
    const parts = [];
    for (const c of kids(tc)) {
      const n = local(c.name);
      if (n === "p") { const t = oneLine(runText(c, { deleted: false })); if (t) parts.push(t); collectRevisions(c); }
      else if (n === "tbl") {
        warn("tabelle annidate appiattite nel testo della cella");
        for (const tr of kids(c, "tr")) parts.push(kids(tr, "tc").map((x) => cellText(x)).join(" | "));
      } else if (n === "sdt") { const t = oneLine(runText(c, { deleted: false })); if (t) parts.push(t); }
    }
    return parts.join("\n");
  };

  const handleTable = (tbl) => {
    page += pageBreaks(tbl);
    const rows = [];
    for (const tr of kids(tbl, "tr")) {
      const cells = [];
      for (const tc of kids(tr, "tc")) {
        const span = Number(attr(kid(kid(tc, "tcPr"), "gridSpan"), "val") ?? 1);
        const t = cellText(tc);
        cells.push(t);
        for (let i = 1; i < span; i++) cells.push(t);
      }
      rows.push(cells);
    }
    if (!rows.length) return;
    const width = Math.max(...rows.map((r) => r.length));
    const norm = rows.map((r) => [...r, ...Array(width - r.length).fill("")]);
    const [headers, ...body] = norm;
    sec.tables.push({ headers: headers.map((h) => oneLine(h)), rows: body });
  };

  // blocchi del corpo in ordine (paragrafi e tabelle, anche dentro sdt/customXml); gallery = dentro il controllo di
  // contenuto "Table of Contents"
  const blocks = [];
  const collect = (node, gallery = false) => {
    for (const c of kids(node)) {
      const n = local(c.name);
      if (n === "p" || n === "tbl") blocks.push({ n, node: c, gallery });
      else if (n === "sdt") {
        const g = attr(kid(kid(kid(c, "sdtPr"), "docPartObj"), "docPartGallery"), "val") ?? "";
        collect(kid(c, "sdtContent") ?? { children: [] }, gallery || /^table of contents$/i.test(g.trim()));
      } else if (n === "customXml" || n === "smartTag") collect(c, gallery);
    }
  };
  collect(body ?? { children: [] });

  // indice: ruolo di ogni paragrafo ("entry" voce, "title" titolo dell'indice, null contenuto)
  const { paragraphs: inField, overflow } = tocFieldParagraphs(body ?? { children: [] });
  if (overflow) warn(`campi del documento oltre il limite (${overflow}): riconoscimento dell'indice dai campi TOC disattivato (restano stili e controlli di contenuto)`);
  const pinfo = blocks.map((b) => {
    if (b.n !== "p") return null;
    const raw = runText(b.node, { deleted: false });
    return { info: paragraphInfo(b.node), raw, text: oneLine(raw) };
  });
  // voce per struttura (stile, campo TOC, controllo "Table of Contents"); un titolo vero dentro l'indice resta un titolo
  const structural = (i) => {
    const m = pinfo[i];
    if (!m?.text || m.info.tocTitle) return false;
    if (!(m.info.toc || inField.has(blocks[i].node) || blocks[i].gallery)) return false;
    return !(m.info.level && !INDEX_TITLE.test(m.text));
  };
  // prossimo paragrafo non vuoto (null se prima viene una tabella o la fine), con un solo passaggio all'indietro
  const nextNonEmpty = new Array(blocks.length).fill(null);
  for (let i = blocks.length - 2; i >= 0; i--) nextNonEmpty[i] = blocks[i + 1].n !== "p" ? null : pinfo[i + 1].text ? i + 1 : nextNonEmpty[i + 1];
  const roles = new Array(blocks.length).fill(null);
  let manual = false;
  for (let i = 0; i < blocks.length; i++) {
    const m = pinfo[i];
    if (!m) { manual = false; continue; }
    if (!m.text) continue;   // i paragrafi vuoti (fine del campo, spaziature) non interrompono l'indice
    if (structural(i)) { roles[i] = INDEX_TITLE.test(m.text) ? "title" : "entry"; continue; }
    if (m.info.tocTitle) { roles[i] = "title"; manual = false; continue; }
    if (manual && isManualEntry(m.raw)) { roles[i] = "entry"; continue; }
    manual = false;
    if (INDEX_TITLE.test(m.text)) {
      const j = nextNonEmpty[i];
      if (j !== null && (structural(j) || isManualEntry(pinfo[j].raw))) { roles[i] = "title"; manual = !structural(j); }
    }
  }

  const toc = [];
  for (let i = 0; i < blocks.length; i++) {
    const { n, node } = blocks[i];
    if (n === "tbl") { lastWasNumbered = false; listCounter = 0; handleTable(node); continue; }
    if (roles[i]) {
      page += pageBreaks(node);
      if (roles[i] === "entry") toc.push(pinfo[i].text);
      lastWasNumbered = false; listCounter = 0;
      continue;
    }
    handleParagraph(node);
    lastWasNumbered = pinfo[i].info.numbered && !pinfo[i].info.level;
    if (!lastWasNumbered) listCounter = 0;
  }
  if (toc.length) {
    doc.meta.toc = toc.slice(0, MAX_TOC_ENTRIES);
    warn(`indice riconosciuto (sommario, indice delle figure): ${toc.length} voci escluse dalle unità di contenuto (in meta.toc${toc.length > MAX_TOC_ENTRIES ? `, le prime ${MAX_TOC_ENTRIES}` : ""})`);
  }
  if (docTitle && !title) doc.title = docTitle;
  if (doc.sections[0].path === "0" && !doc.sections[0].paragraphs.length && !doc.sections[0].tables.length && !doc.sections[0].figures.length) doc.sections.shift();
  doc.page_count = page;
  return finishDoc(doc);
}

export const parse = parseDocx;
runParserCli(import.meta.url, { name: "parse-docx", ext: ".docx", parse: parseDocx, errors: [ZipError] });
