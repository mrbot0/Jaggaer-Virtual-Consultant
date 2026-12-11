// Punti aperti pa-1, punto 5: il parser xlsx a flusso (3.4.0) era più lento del precedente (446 s → 496 s sui 762 xlsx
// ENEL). Il profilo indica gli attributi di cella (attrsOf), oneLine (cinque sostituzioni con RegExp per cella) e cellRef.
// Le scorciatoie devono dare gli stessi valori delle funzioni di sempre: qui l'equivalenza su ogni carattere BMP, su
// stringhe casuali e su attributi e riferimenti costruiti apposta; l'uscita identica byte per byte sui 762 xlsx reali è
// verificata fuori dalla suite (dati del cliente). Dati sintetici.
import { test } from "node:test";
import assert from "node:assert/strict";
import { oneLine } from "../../scripts/ingest/lib/parsed.mjs";
import { parseXlsx, cellRef, _internals } from "../../scripts/ingest/parse-xlsx.mjs";
import { makeZip } from "../helpers/zip-write.mjs";

const { attrsOf, rtOf, oneLineFast } = _internals;
function rng(seed) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32); }

test("oneLineFast = oneLine: ogni carattere BMP in quattro posizioni e stringhe casuali di caratteri critici", () => {
  for (let cp = 0; cp <= 0xffff; cp++) {
    const c = String.fromCharCode(cp);
    for (const s of [`a${c}b`, `${c}a`, `a${c}`, `${c}${c}`]) if (oneLineFast(s) !== oneLine(s)) assert.fail(`U+${cp.toString(16)} in ${JSON.stringify(s)}`);
  }
  const alpha = ["a", "Z", " ", "  ", "\t", "\n", "\r", "\v", "\f", "\u00a0", "\u0001", "\u001c", "\u001f", "\u007f", "\u0085", "\u1680", "\u180e", "\u2007", "\u200b", "\u2028", "\u2029", "\u202f", "\u3000", "\ufeff", "é", "😀", "\ud800"];
  const r = rng(7);
  for (let i = 0; i < 50000; i++) {
    let s = "";
    for (let k = Math.floor(r() * 10); k > 0; k--) s += alpha[Math.floor(r() * alpha.length)];
    assert.equal(oneLineFast(s), oneLine(s), JSON.stringify(s));
  }
  assert.equal(oneLineFast(""), "");
});

test("rtOf = attributi r e t di attrsOf (prima occorrenza, prefisso tolto, entità decodificate)", () => {
  const pick = (s) => { const o = attrsOf(s); return { r: o.r, t: o.t }; };
  const cases = [``, ` r="A1"`, ` r="A1" t="s"`, ` t='inlineStr' r='B2'`, ` x:r="C3" x:t="str"`, ` r="A1" r="B2" t="s" t="n"`,
    ` t="s" s="3" spans="1:4" ht="15"`, ` r="&#65;1" t="&quot;s&quot;"`, ` r="" t=""`, ` a:b:r="Z9"`, ` R="A1" T="s"`, ` r = "A1"`,
    `r="A1"`, ` foo-r="x" t-x="y"`, ` t="s"t="n"`, ` s="1" x14ac:dyDescent="0.25" r="D4"`, ` r="A&amp;1" t='e'`, ` xr:uid="{1}" r="E5"`];
  for (const s of cases) assert.deepEqual(rtOf(s), pick(s), JSON.stringify(s));
  const toks = [" r=\"A1\"", " t=\"s\"", " x:r='B2'", " x:t=\"n\"", " s=\"4\"", " r=\"&lt;\"", " spans=\"1:3\"", " r", "=", "\"", "'", " ", "t='inlineStr'", "\tr=\"C9\""];
  const r = rng(11);
  for (let i = 0; i < 20000; i++) {
    let s = "";
    for (let k = Math.floor(r() * 7); k > 0; k--) s += toks[Math.floor(r() * toks.length)];
    assert.deepEqual(rtOf(s), pick(s), JSON.stringify(s));
  }
});

test("cellRef con la scorciatoia = la RegExp di sempre", () => {
  const colIndex = (letters) => { let n = 0; for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
  const ref = (x) => { const m = /^\$?([A-Z]+)\$?(\d+)$/i.exec(String(x).trim()); return m ? { c: colIndex(m[1]), r: Number(m[2]) - 1 } : null; };
  const cases = ["A1", "a1", "$A$1", "A$1", "$a1", " A1 ", "\tB2\n", "XFD1048576", "xfd1048576", "AA0", "A", "1", "", "A1B", "Ä1", "ı1", "ſ1",
    "A01", "A-1", "A1.5", "@1", "[1", "`1", "{1", "A١", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1", "A99999999999999999999999", "$$A1", "A$$1", "A 1",
    undefined, null, 12, "A1\u00a0", "\ufeffA1"];
  for (const x of cases) assert.deepEqual(cellRef(x), ref(x), JSON.stringify(x));
  const chars = "AaZz$ 019Bb@[`{";
  const r = rng(5);
  for (let i = 0; i < 50000; i++) {
    let s = "";
    for (let k = Math.floor(r() * 6); k > 0; k--) s += chars[Math.floor(r() * chars.length)];
    assert.deepEqual(cellRef(s), ref(s), JSON.stringify(s));
  }
});

test("foglio con spazi critici, attributi con prefisso e riferimenti in minuscolo: celle = oneLine del testo, nella posizione giusta", () => {
  const raw = ["Codice", "  doppio  spazio ", "a\tb", "riga1\nriga2", "nbsp\u00a0qui", "ctrl\u001cx", "ok semplice", "\u2028sep", "x\ufeffy", "😀 emoji"];
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const sst = `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${raw.map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`).join("")}</sst>`;
  const cells = raw.map((_, i) => `<x:c r="${String.fromCharCode(97 + i)}2" x:t="s"><x:v>${i}</x:v></x:c>`).join("");
  const inl = raw.map((s, i) => `<x:c r="$${String.fromCharCode(65 + i)}$3" t="inlineStr"><x:is><x:t>${esc(s)}</x:t></x:is></x:c>`).join("");
  const str = raw.map((s, i) => `<x:c t="str" s="2"><x:f>A1</x:f><x:v>${esc(s)}</x:v></x:c>`).join("");
  const head = raw.map((_, i) => `<x:c r="${String.fromCharCode(65 + i)}1" t="inlineStr"><x:is><x:t>H${i}</x:t></x:is></x:c>`).join("");
  const sheet = `<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="1">${head}</x:row><x:row r="2" spans="1:10">${cells}</x:row><x:row x:r="3">${inl}</x:row><x:row>${str}</x:row></x:sheetData></x:worksheet>`;
  const WB = `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const RELS = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`;
  const buf = makeZip([{ name: "xl/workbook.xml", data: WB }, { name: "xl/_rels/workbook.xml.rels", data: RELS }, { name: "xl/sharedStrings.xml", data: sst }, { name: "xl/worksheets/sheet1.xml", data: sheet }]);
  const t = parseXlsx(buf, { id: "spazi" }).sections[0].tables[0];
  const want = raw.map((s) => oneLine(s) || null);
  assert.deepEqual(t.headers, raw.map((_, i) => `H${i}`));
  assert.deepEqual(t.rows, [want, want, want]);
  // la stessa cartella letta a pezzi minimi (confini dentro le celle) dà lo stesso documento
  assert.deepEqual(parseXlsx(buf, { id: "spazi", limits: { streamChunkBytes: 7 } }), parseXlsx(buf, { id: "spazi" }));
});
