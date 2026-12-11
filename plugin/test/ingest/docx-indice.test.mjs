// Punto aperto 1 (pa-2, ENEL): le voci dell'indice di un DOCX (campo TOC, stili «toc n»/«Sommario n», «table of figures»,
// controllo di contenuto «Table of Contents») diventavano paragrafi di contenuto e, con i titoli numerati «1.», unità
// `procedura` («1. Introduzione 3», «2. Procedura di acquisto 4»); il titolo «Indice delle figure» in stile Titolo 1 apriva
// una sezione che inghiottiva il documento. Ora l'indice è riconosciuto: le voci non generano unità di contenuto (restano
// in meta.toc, con un avviso), i titoli veri restano.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDocx } from "../../scripts/ingest/parse-docx.mjs";
import { segmentUnits } from "../../scripts/ingest/segment.mjs";
import { validateWith } from "../../scripts/lib/schemas.mjs";
import { makeZip } from "../helpers/zip-write.mjs";

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
// run di testo; "\t" → <w:tab/>
const runs = (text) => text.split("\t").map((t, i) => `${i ? "<w:r><w:tab/></w:r>" : ""}${t ? `<w:r><w:t xml:space="preserve">${esc(t)}</w:t></w:r>` : ""}`).join("");
const fld = (type) => `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`;
const instr = (t) => `<w:r><w:instrText xml:space="preserve">${esc(t)}</w:instrText></w:r>`;
const p = (text, { style = null, before = "", after = "" } = {}) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}${before}${runs(text)}${after}</w:p>`;
const style = (id, name, extra = "") => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/>${extra}</w:style>`;
const STYLES = `<w:styles ${W}>${style("Heading1", "heading 1")}${style("Heading2", "heading 2")}${style("TOC1", "toc 1")}${style("TOC2", "toc 2")}`
  + `${style("TOCHeading", "TOC Heading", '<w:pPr><w:outlineLvl w:val="0"/></w:pPr>')}${style("Indicedellefigure", "table of figures")}</w:styles>`;
const docx = (body, { styles = STYLES } = {}) => makeZip([
  { name: "word/document.xml", data: `<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body>${body}</w:body></w:document>` },
  ...(styles ? [{ name: "word/styles.xml", data: styles }] : []),
]);
const CONTENT = [
  p("Introduzione", { style: "Heading1" }),
  p("Questo documento descrive il processo di acquisto."),
  p("Procedura di acquisto", { style: "Heading1" }),
  p("Per creare una richiesta:"),
  p("1. Aprire il menu Acquisti."),
  p("2. Selezionare Nuova richiesta."),
  p("3. Salvare in bozza."),
].join("");
const unitsOf = (d) => segmentUnits(d, { docCode: "C.ACME.XSC.DOC.0001" }).units;

test("indice in un controllo «Table of Contents» con campo TOC e stili toc n: nessuna unità dalle voci, titoli veri intatti", () => {
  const toc = `<w:sdt><w:sdtPr><w:docPartObj><w:docPartGallery w:val="Table of Contents"/><w:docPartUnique/></w:docPartObj></w:sdtPr><w:sdtContent>`
    + p("Sommario", { style: "TOCHeading" })
    + p("1.\tIntroduzione\t3", { style: "TOC1", before: `${fld("begin")}${instr(' TOC \\o "1-3" \\h \\z \\u ')}${fld("separate")}` })
    + p("2.\tProcedura di acquisto\t4", { style: "TOC1" })
    + p("2.1\tCreazione della richiesta\t4", { style: "TOC2" })
    + p("3.\tNote\t5", { style: "TOC1", after: fld("end") })
    + "</w:sdtContent></w:sdt>";
  const d = parseDocx(docx(toc + CONTENT), { id: "demo-toc" });
  assert.ok(validateWith("parsed-doc.schema.json", d).ok);
  assert.deepEqual(d.sections.map((s) => s.title), ["Introduzione", "Procedura di acquisto"], "il titolo dell'indice (TOC Heading con outlineLvl 0) non apre una sezione");
  assert.ok(!d.sections.some((s) => s.paragraphs.some((x) => /Introduzione 3|Note 5/.test(x))), "le voci non sono paragrafi di contenuto");
  assert.deepEqual(d.meta.toc, ["1. Introduzione 3", "2. Procedura di acquisto 4", "2.1 Creazione della richiesta 4", "3. Note 5"]);
  assert.ok(d.warnings.some((w) => /indice/.test(w) && /4 voci/.test(w)), JSON.stringify(d.warnings));
  const units = unitsOf(d);
  const proc = units.filter((u) => u.type === "procedura");
  assert.equal(proc.length, 1, `una sola procedura (quella vera): ${JSON.stringify(proc.map((u) => u.text))}`);
  assert.match(proc[0].text, /Aprire il menu Acquisti/);
  assert.ok(!units.some((u) => /Introduzione 3|Sommario/.test(u.text)), "nessuna unità dalle voci né dal titolo dell'indice");
});

test("indice da solo campo TOC (senza stili) con titolo «Sommario» e «Indice delle figure» in stile Titolo 1: escluso, il contenuto non finisce sotto l'indice", () => {
  const body = p("Sommario")
    + p("1.\tIntroduzione\t3", { before: `${fld("begin")}${instr(" TOC \\h \\u \\z ")}${fld("separate")}` })
    + p("2.\tProcedura di acquisto\t4")
    + p("", { after: fld("end") })
    + p("Indice delle figure", { style: "Heading1" })
    + p("Figura 1 – Nuova richiesta\t7", { style: "Indicedellefigure", before: `${fld("begin")}${instr(' TOC \\h \\z \\c "Figura" ')}${fld("separate")}` })
    + p("Figura 2 – Salvataggio\t8", { style: "Indicedellefigure", after: fld("end") })
    + CONTENT;
  const d = parseDocx(docx(body), { id: "demo-toc2" });
  assert.deepEqual(d.sections.map((s) => s.title), ["Introduzione", "Procedura di acquisto"]);
  assert.deepEqual(d.meta.toc, ["1. Introduzione 3", "2. Procedura di acquisto 4", "Figura 1 – Nuova richiesta 7", "Figura 2 – Salvataggio 8"]);
  const units = unitsOf(d);
  assert.equal(units.filter((u) => u.type === "procedura").length, 1);
  assert.ok(!units.some((u) => /Sommario|Indice delle figure|Figura 1/.test(u.text)), JSON.stringify(units.map((u) => u.text)));
});

test("campo TOC mai chiuso (documento rovinato): il contenuto non si perde; indice scritto a mano (puntini, tabulazione) dopo «Indice»: escluso", () => {
  const broken = p("1.\tIntroduzione\t3", { before: `${fld("begin")}${instr(" TOC \\o ")}${fld("separate")}` }) + CONTENT;
  const d = parseDocx(docx(broken), { id: "demo-rotto" });
  assert.deepEqual(d.sections.filter((s) => s.path !== "0").map((s) => s.title), ["Introduzione", "Procedura di acquisto"], "senza la fine del campo l'indice non si estende al documento");
  assert.ok(d.sections.find((s) => s.title === "Procedura di acquisto").paragraphs.includes("1. Aprire il menu Acquisti."));
  assert.equal(d.meta.toc, undefined, "un campo mai chiuso non è un indice");
  const manual = p("Indice") + p("Introduzione ........ 3") + p("Procedura di acquisto\t4") + CONTENT;
  const m = parseDocx(docx(manual, { styles: null }), { id: "demo-manuale" });
  assert.deepEqual(m.meta.toc, ["Introduzione ........ 3", "Procedura di acquisto 4"]);
  assert.ok(!unitsOf(m).some((u) => /Indice|\.\.\.\. 3/.test(u.text)));
});

test("i titoli veri restano: «Indice» seguito da prosa resta un titolo; un titolo che contiene la parola non è un indice", () => {
  const body = p("Indice", { style: "Heading1" }) + p("L'indice dei prezzi si aggiorna ogni mese.")
    + p("Indice di soddisfazione dei fornitori", { style: "Heading1" }) + p("1. Calcolare la media.") + p("2. Pubblicare il valore.");
  const d = parseDocx(docx(body), { id: "demo-titoli" });
  assert.deepEqual(d.sections.map((s) => s.title), ["Indice", "Indice di soddisfazione dei fornitori"]);
  assert.equal(d.meta.toc, undefined);
  assert.equal(unitsOf(d).filter((u) => u.type === "procedura").length, 1);
});
