// Punto aperto 2 (pa-2, ENEL): le frecce dei font Symbol e Wingdings uscivano illeggibili dal PDF. Font semplice Symbol
// senza /ToUnicode (Catalogo_WeBuy_E2E.pdf: «PR ® PO ® GR», 0xAE letto come Latin-1); Wingdings con /ToUnicode verso l'area
// d'uso privato (ENEL SAP Integration…pdf: U+F0DF, la freccia «<--» di Word, diventava un punto elenco). Ora la tabella
// documentata di scripts/ingest/lib/symbol-fonts.mjs, scelta dal nome del font, dà il carattere Unicode.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePdf } from "../../scripts/ingest/parse-pdf.mjs";
import { segmentUnits } from "../../scripts/ingest/segment.mjs";
import { symbolFamily, symbolChar, mapPrivateUse, SYMBOL, WINGDINGS } from "../../scripts/ingest/lib/symbol-fonts.mjs";
import { pdfFile } from "../fixtures/docs/build-fixtures.mjs";

const cmap = (pairs) => `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${pairs.length} beginbfchar\n${pairs.map(([c, u]) => `<${c}> <${u}>`).join("\n")}\nendbfchar\nendcmap\nend end`;
// pagina con i font: F1 Helvetica, F2 Symbol semplice, F3 Wingdings Type0 con ToUnicode PUA, F4 SymbolMT Type0 con ToUnicode
// PUA, F5 Wingdings semplice senza ToUnicode, F6 un font qualunque con un carattere PUA
function pdf(content) {
  return pdfFile([
    { dict: "<< /Type /Catalog /Pages 2 0 R >>" },
    { dict: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
    { dict: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R /F4 9 0 R /F5 11 0 R /F6 12 0 R >> >> >>" },
    { dict: "<< >>", stream: Buffer.from(content, "latin1") },
    { dict: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>" },
    { dict: "<< /Type /Font /Subtype /Type1 /BaseFont /Symbol >>" },
    { dict: "<< /Type /Font /Subtype /Type0 /BaseFont /BCEGEE+Wingdings-Regular /Encoding /Identity-H /ToUnicode 8 0 R >>" },
    { dict: "<< >>", stream: Buffer.from(cmap([["0001", "F0E0"], ["0002", "F0DF"], ["0003", "F0E8"], ["0004", "F0A7"], ["0005", "F0FC"]]), "latin1") },
    { dict: "<< /Type /Font /Subtype /Type0 /BaseFont /BCDPEE+SymbolMT /Encoding /Identity-H /ToUnicode 10 0 R >>" },
    { dict: "<< >>", stream: Buffer.from(cmap([["0001", "F0AE"], ["0002", "F0B7"], ["0003", "F0DE"]]), "latin1") },
    { dict: "<< /Type /Font /Subtype /TrueType /BaseFont /Wingdings >>" },
    { dict: "<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+Calibri /Encoding /Identity-H /ToUnicode 13 0 R >>" },
    { dict: "<< >>", stream: Buffer.from(cmap([["0001", "F0E0"], ["0041", "0041"]]), "latin1") },
  ]);
}
const lines = (d) => d.sections.flatMap((s) => [s.title, ...s.paragraphs]);
const line = (y, parts) => `BT 72 ${y} Td ${parts.map(([f, s]) => `/${f} 11 Tf ${s} Tj`).join(" ")} ET\n`;

test("font Symbol semplice senza ToUnicode: 0xAE → «→», 0xAB → «↔», 0xDE → «⇒» (prima «®», ««», «Þ»)", () => {
  const d = parsePdf(pdf(line(700, [["F1", "(Sequenza PR )"], ["F2", "(\\256)"], ["F1", "( PO )"], ["F2", "(\\253)"], ["F1", "( GR )"], ["F2", "(\\336)"], ["F1", "( fattura)"]])), { id: "sym" });
  assert.ok(lines(d).includes("Sequenza PR → PO ↔ GR ⇒ fattura"), JSON.stringify(lines(d)));
});

test("Wingdings con ToUnicode nell'area d'uso privato: frecce di Word «-->», «<--», «==>» → «→ ← ⇒»; punti elenco e spunta", () => {
  const content = line(700, [["F1", "(WS ContractImport )"], ["F3", "<0002>"], ["F1", "( Error messages)"]])
    + line(680, [["F1", "(Jaggaer )"], ["F3", "<0001>"], ["F1", "( SAP )"], ["F3", "<0003>"], ["F1", "( conferma )"], ["F3", "<0005>"]])
    + line(640, [["F3", "<0004>"], ["F1", "(prima voce dell'elenco)"]])
    + line(620, [["F3", "<0004>"], ["F1", "(seconda voce dell'elenco)"]]);
  const d = parsePdf(pdf(content), { id: "wing" });
  const l = lines(d);
  assert.ok(l.some((x) => x.includes("WS ContractImport ← Error messages")), JSON.stringify(l));
  assert.ok(l.some((x) => x.includes("Jaggaer → SAP ⇒ conferma ✓")), JSON.stringify(l));
  assert.ok(l.some((x) => /^• prima voce dell'elenco/.test(x)), "il quadratino di Wingdings resta un punto elenco");
  assert.ok(!l.some((x) => /[-]/.test(x)), "nessun carattere dell'area d'uso privato nel testo");
});

test("SymbolMT con ToUnicode PUA (U+F0AE, U+F0DE) e font Wingdings semplice senza ToUnicode (0xE0, 0xE8, «l»)", () => {
  const content = line(700, [["F1", "(Ordine )"], ["F4", "<0001>"], ["F1", "( contratto )"], ["F4", "<0003>"], ["F1", "( rilascio)"]])
    + line(660, [["F4", "<0002>"], ["F1", "(voce con il punto di Symbol)"]])
    + line(620, [["F1", "(Carrello )"], ["F5", "(\\340)"], ["F1", "( RdA )"], ["F5", "(\\350)"], ["F1", "( OdA)"]])
    + line(580, [["F5", "(l)"], ["F1", "(voce con il cerchio di Wingdings)"]]);
  const l = lines(parsePdf(pdf(content), { id: "mix" }));
  assert.ok(l.some((x) => x.includes("Ordine → contratto ⇒ rilascio")), JSON.stringify(l));
  assert.ok(l.some((x) => /^• voce con il punto di Symbol/.test(x)), JSON.stringify(l));
  assert.ok(l.some((x) => x.includes("Carrello → RdA ⇒ OdA")), JSON.stringify(l));
  assert.ok(l.some((x) => /^• voce con il cerchio di Wingdings/.test(x)), JSON.stringify(l));
});

test("font sconosciuto con un carattere PUA: resta il punto elenco di prima (nessuna tabella indovinata); le liste restano liste", () => {
  const content = line(700, [["F6", "<0001>"], ["F1", "(Aprire il menu Acquisti.)"]]) + line(680, [["F6", "<0001>"], ["F1", "(Selezionare Nuova richiesta.)"]]);
  const d = parsePdf(pdf(content), { id: "unk" });
  assert.ok(lines(d).some((x) => x.startsWith("• Aprire il menu Acquisti.")), JSON.stringify(lines(d)));
  const { units } = segmentUnits(d);
  assert.ok(units.some((u) => u.type === "procedura"), "i punti elenco imperativi restano una procedura");
});

test("tabella: famiglia dal nome del font (prefisso di sottoinsieme, MT, -Regular); codici e PUA", () => {
  assert.equal(symbolFamily("BCDPEE+SymbolMT"), "symbol");
  assert.equal(symbolFamily("Symbol"), "symbol");
  assert.equal(symbolFamily("ABCDEF+Wingdings-Regular"), "wingdings");
  assert.equal(symbolFamily("Wingdings2"), null, "Wingdings 2 e 3 hanno altre tabelle: non indovinate");
  assert.equal(symbolFamily("Calibri"), null);
  assert.equal(symbolChar("symbol", 0xae), "→");
  assert.equal(symbolChar("symbol", 0xde), "⇒");
  assert.equal(symbolChar("wingdings", 0xe0), "→");
  assert.equal(symbolChar("wingdings", 0xe8), "⇒");
  assert.equal(symbolChar("wingdings", 0x99), null, "codice fuori tabella");
  assert.equal(mapPrivateUse("AB", "wingdings"), "A→B");
  assert.equal(mapPrivateUse("AB", "symbol"), "A◊B", "stesso codice, font diverso: losanga di Symbol");
  assert.equal(mapPrivateUse("x", null), "• x");
  for (const t of [SYMBOL, WINGDINGS]) for (const [k, v] of Object.entries(t)) assert.ok(Number(k) >= 0x20 && Number(k) <= 0xff && typeof v === "string", `voce ${k}`);
});
