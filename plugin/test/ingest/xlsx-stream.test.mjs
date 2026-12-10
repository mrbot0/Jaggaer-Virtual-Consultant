// Punto 8a del piano velocità/stabilità (perf-4): fogli xlsx con una voce ZIP oltre 64 MB. Sintomo: 5 xlsx ENEL (un
// foglio di 218 MB) nel residuo «archivio ZIP rifiutato: voce troppo grande». Ora la voce del foglio si decomprime a
// flusso (inflateRaw a pezzi, mai l'XML intero in memoria) e alimenta lo scanner lineare di sheetData, sicuro sui confini
// dei pezzi; oltre il tetto di righe si conserva un campione (le prime righe e un campione sistematico delle successive),
// con un avviso e la copertura dichiarata nel documento normalizzato. Fixture sintetiche (nessun dato reale).
import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ParseError } from "../../scripts/ingest/lib/parsed.mjs";
import { parseXlsx, LIMITS as XLSX_LIMITS } from "../../scripts/ingest/parse-xlsx.mjs";
import { openZip, ZipError, LIMITS } from "../../scripts/ingest/lib/zip.mjs";
import { segmentUnits } from "../../scripts/ingest/segment.mjs";
import { makeZip } from "../helpers/zip-write.mjs";

const WB = `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Dati" sheetId="1" r:id="rId1"/></sheets></workbook>`;
const RELS = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`;
const xlsx = (sheetXml, extra = []) => makeZip([{ name: "xl/workbook.xml", data: WB }, { name: "xl/_rels/workbook.xml.rels", data: RELS }, { name: "xl/worksheets/sheet1.xml", data: sheetXml }, ...extra]);

// foglio "di log": intestazione + n righe (codice, numero, stato, nota lunga) — ogni riga ≈ 230 byte di XML
function logSheet(n) {
  const parts = [`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:D${n + 1}"/><sheetData>`,
    `<row r="1"><c r="A1" t="inlineStr"><is><t>Codice</t></is></c><c r="B1" t="inlineStr"><is><t>Numero</t></is></c><c r="C1" t="inlineStr"><is><t>Stato</t></is></c><c r="D1" t="inlineStr"><is><t>Nota</t></is></c></row>`];
  for (let i = 1; i <= n; i++) {
    const r = i + 1;
    parts.push(`<row r="${r}" spans="1:4"><c r="A${r}" t="inlineStr"><is><t>PR${String(i).padStart(7, "0")}</t></is></c><c r="B${r}"><v>${i}</v></c><c r="C${r}" t="inlineStr"><is><t>${i % 3 ? "aperto" : "chiuso"}</t></is></c><c r="D${r}" t="inlineStr"><is><t>riga di prova ${i} con un testo che allunga la cella</t></is></c></row>`);
  }
  parts.push(`</sheetData><mergeCells count="1"><mergeCell ref="A1:A1"/></mergeCells></worksheet>`);
  return parts.join("");
}

test("foglio con la voce ZIP oltre 64 MB: letto a flusso (prima residuo «voce troppo grande»), righe oltre il tetto campionate con avviso e copertura", () => {
  const n = 300000;
  const xml = logSheet(n);
  assert.ok(Buffer.byteLength(xml) > LIMITS.maxEntryBytes, `il foglio sintetico supera ${LIMITS.maxEntryBytes} byte (${Buffer.byteLength(xml)})`);
  const buf = xlsx(xml);
  const doc = parseXlsx(buf, { id: "log" });
  const t = doc.sections[0].tables[0];
  assert.deepEqual(t.headers, ["Codice", "Numero", "Stato", "Nota"]);
  assert.ok(t.rows.length <= XLSX_LIMITS.maxRows, `righe conservate ${t.rows.length} ≤ ${XLSX_LIMITS.maxRows}`);
  assert.equal(t.rows_total, n, "righe di dati del foglio dichiarate per intero");
  assert.equal(t.sample.rows_total, n);
  assert.equal(t.sample.rows_kept, t.rows.length);
  assert.ok(t.sample.coverage > 0 && t.sample.coverage < 1);
  // le prime righe restano tutte e nell'ordine; il resto è un campione sistematico in ordine crescente
  const head = t.sample.head;
  assert.ok(head >= 400, "la testa copre almeno la soglia dei dataset di segment (DATASET_ROWS)");
  for (let i = 0; i < head; i++) assert.equal(t.rows[i][1], i + 1);
  const tail = t.rows.slice(head).map((r) => r[1]);
  for (let i = 1; i < tail.length; i++) assert.equal(tail[i] - tail[i - 1], t.sample.stride, "passo costante del campione");
  assert.ok(tail.at(-1) > n - 2 * t.sample.stride, "il campione arriva in fondo al foglio");
  assert.ok((doc.warnings ?? []).some((w) => /Dati/.test(w) && /campione/.test(w) && /300000/.test(w)), JSON.stringify(doc.warnings));
  // segment conta come oltre il campione anche le righe non conservate dal parser
  const { overflow } = segmentUnits(doc, { docCode: "C.ACME.XSC.DOC.0001" });
  assert.equal(overflow[0].rows_total, n);
});

test("scanner a flusso sicuro sui confini dei pezzi: caratteri multibyte, righe e </sheetData> spezzati, prefissi, righe senza r e chiuse, unioni e convalide dopo i dati", () => {
  const sst = `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3"><si><t>Città</t></si><si><r><t>Prezzo </t></r><r><t>€</t></r></si><si><t xml:space="preserve">emoji 😀 中文</t><rPh><t>ふりがな</t></rPh></si></sst>`;
  const sheet = `﻿<?xml version="1.0" encoding="UTF-8"?><x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetPr/><x:sheetData>` +
    `<x:row r="1"><x:c r="A1" t="s"><x:v>0</x:v></x:c><x:c r="B1" t="s"><x:v>1</x:v></x:c><x:c r="C1" t="s"><x:v>2</x:v></x:c></x:row>` +
    `<x:row r="2"/><x:row><x:c r="A3" t="inlineStr"><x:is><x:t>Perù &amp; Ñandú</x:t></x:is></x:c><x:c r="B3"><x:v>12.5</x:v></x:c><x:c r="C3" t="b"><x:v>1</x:v></x:c></x:row>` +
    `<x:row r="4"><x:c r="A4" t="inlineStr"><x:is><x:t>unita</x:t></x:is></x:c></x:row>` +
    `<x:row r="5"><x:c r="A5" t="str"><x:v>formula €</x:v></x:c><x:c r="C5"><x:v>3</x:v></x:c></x:row></x:sheetData>` +
    `<x:mergeCells count="1"><x:mergeCell ref="A4:B4"/></x:mergeCells><x:dataValidations count="1"><x:dataValidation type="list" sqref="C2:C9"><x:formula1>"sì,no,forse"</x:formula1></x:dataValidation></x:dataValidations></x:worksheet>`;
  const buf = xlsx(sheet, [{ name: "xl/sharedStrings.xml", data: sst }]);
  const ref = parseXlsx(buf, { id: "c" });
  const t = ref.sections[0].tables[0];
  assert.deepEqual(t.headers, ["Città", "Prezzo €", "emoji 😀 中文"]);
  assert.deepEqual(t.rows, [[null, null, null], ["Perù & Ñandú", 12.5, true], ["unita", "unita", null], ["formula €", null, 3]]);
  assert.deepEqual(ref.sections[0].validations, [{ sqref: "C2:C9", type: "list", values: ["sì", "no", "forse"], source: null }]);
  assert.equal(t.sample, undefined, "sotto il tetto nessun campione");
  for (const streamChunkBytes of [1, 2, 3, 5, 7, 64]) {
    assert.deepEqual(parseXlsx(buf, { id: "c", limits: { streamChunkBytes } }), ref, `pezzi da ${streamChunkBytes} byte`);
  }
});

test("tetto di righe passabile: sotto il tetto il foglio resta intero e identico; sopra, testa + campione deterministico (stesso risultato a ogni lettura)", () => {
  const buf = xlsx(logSheet(1000));
  const full = parseXlsx(buf, { id: "l" });
  assert.equal(full.sections[0].tables[0].rows.length, 1000);
  assert.equal(full.sections[0].tables[0].sample, undefined);
  assert.equal(full.sections[0].tables[0].rows_total, undefined, "senza campione nessun campo nuovo (golden invariati)");
  // il tetto vale per le voci oltre maxFullEntryBytes (qui 0: ogni foglio)
  const a = parseXlsx(buf, { id: "l", limits: { maxRows: 300, headRows: 100, maxFullEntryBytes: 0 } });
  const b = parseXlsx(buf, { id: "l", limits: { maxRows: 300, headRows: 100, maxFullEntryBytes: 0, streamChunkBytes: 11 } });
  assert.deepEqual(a, b);
  const t = a.sections[0].tables[0];
  assert.ok(t.rows.length <= 300 - 1, "il tetto conta anche l'intestazione");
  assert.equal(t.rows_total, 1000);
  assert.deepEqual(t.rows.slice(0, 99).map((r) => r[1]), Array.from({ length: 99 }, (_, i) => i + 1));
});

// regressione trovata confrontando i due parser su tutti gli xlsx ENEL: con il tetto per ogni foglio, 225 file che la base
// leggeva interi (fogli da 20.000 a 1 milione di righe entro 64 MB) uscivano campionati
test("foglio entro il vecchio limite della voce (64 MB) con più righe del tetto: letto per intero come prima, nessun campione", () => {
  const n = XLSX_LIMITS.maxRows + 5000;
  const xml = logSheet(n);
  assert.ok(Buffer.byteLength(xml) < LIMITS.maxEntryBytes);
  const t = parseXlsx(xlsx(xml), { id: "m" }).sections[0].tables[0];
  assert.equal(t.rows.length, n);
  assert.equal(t.sample, undefined);
  assert.equal(t.rows_total, undefined);
});

// Correzioni di revisione (perf-4): (1) enforce() non terminava se il campione non rientrava nei tetti nemmeno con la sola
// riga t=0 (0 % stride è sempre 0); (2) la riga incompleta in attesa della chiusura cresceva senza tetto e si riscandiva
// da capo a ogni pezzo; (3) le shared strings a flusso non avevano più il tetto che prima dava la dimensione della voce.
const PARSER = new URL("../../scripts/ingest/parse-xlsx.mjs", import.meta.url).href;
// in un processo a parte con un tempo massimo: un ciclo infinito fa fallire il test invece di bloccare la suite
function parseIsolated(buf, limits, ms = 30000) {
  const f = join(mkdtempSync(join(tmpdir(), "p4-xlsx-")), "f.xlsx");
  writeFileSync(f, buf);
  const code = `import { readFileSync } from "node:fs"; const { parseXlsx } = await import(${JSON.stringify(PARSER)});
try { const d = parseXlsx(readFileSync(${JSON.stringify(f)}), { id: "w", limits: ${JSON.stringify(limits)} }); console.log(JSON.stringify({ ok: true, warnings: d.warnings, tables: d.sections.flatMap((s) => s.tables.map((t) => ({ rows: t.rows.length, sample: t.sample ?? null }))) })); }
catch (e) { console.log(JSON.stringify({ ok: false, name: e.name, reason: e.reason ?? e.message, residue: e.residue ?? null })); }`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { timeout: ms, encoding: "utf8" });
  assert.equal(r.error?.code, undefined, `lettura non terminata entro ${ms} ms (ciclo infinito?)`);
  return JSON.parse(r.stdout.trim().split("\n").at(-1));
}
const colName = (n) => { let s = ""; for (n += 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };

test("campione che non rientra nei tetti: la lettura termina sempre (testa troppo larga ⇒ residuo «oltre N celle»; tetto senza posto per il campione ⇒ solo le prime righe, dichiarato)", () => {
  // 100 righe con due celle, in A e nella colonna 700: la sola testa (10 righe × 700 colonne) supera maxCells
  const wide = [`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`];
  for (let r = 1; r <= 100; r++) wide.push(`<row r="${r}"><c r="A${r}"><v>${r}</v></c><c r="${colName(699)}${r}"><v>${r * 2}</v></c></row>`);
  wide.push("</sheetData></worksheet>");
  const a = parseIsolated(xlsx(wide.join("")), { maxRows: 30, headRows: 10, maxCells: 5000, maxFullEntryBytes: 0 });
  assert.equal(a.ok, false, JSON.stringify(a));
  assert.equal(a.name, "ParseError");
  assert.match(a.reason, /oltre 5000 celle/);
  // maxRows = headRows: nessun posto per il campione ⇒ restano le prime righe, con avviso e copertura
  const b = parseIsolated(xlsx(logSheet(100)), { maxRows: 10, headRows: 10, maxFullEntryBytes: 0 });
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.tables[0].rows, 9);
  assert.equal(b.tables[0].sample.rows_total, 100);
  assert.equal(b.tables[0].sample.stride, undefined);
  assert.ok(b.warnings.some((w) => /solo le prime 9/.test(w)), JSON.stringify(b.warnings));
});

test("riga incompleta oltre il tetto (senza chiusura o enorme): residuo tracciato invece di crescere fino all'intera voce", () => {
  const cells = Array.from({ length: 40000 }, (_, i) => `<c r="${colName(i % 16000)}1"><v>${i}</v></c>`).join("");
  const xml = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">${cells}</sheetData></worksheet>`;
  assert.throws(() => parseXlsx(xlsx(xml), { id: "r", limits: { maxPendingBytes: 256 * 1024, streamChunkBytes: 16384 } }),
    (e) => e instanceof ParseError && e.residue === "unsupported" && /riga/.test(e.reason ?? e.message) && /oltre/.test(e.reason ?? e.message));
  // sotto il tetto la stessa riga (chiusa) si legge come prima
  const ok = parseXlsx(xlsx(xml.replace("</sheetData>", "</row></sheetData>")), { id: "r", limits: { streamChunkBytes: 16384 } });
  assert.equal(ok.sections[0].tables[0].headers.length, 16000);
});

test("shared strings a flusso con tetti (numero, caratteri, stringa incompleta): oltre ⇒ residuo tracciato", () => {
  const sst = (n, extra = "") => `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${Array.from({ length: n }, (_, i) => `<si><t>stringa ${i}</t></si>`).join("")}${extra}</sst>`;
  const sheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>`;
  const book = (s) => xlsx(sheet, [{ name: "xl/sharedStrings.xml", data: s }]);
  const residue = (re) => (e) => e instanceof ParseError && e.residue === "unsupported" && re.test(e.reason ?? e.message);
  assert.throws(() => parseXlsx(book(sst(3000)), { id: "s", limits: { maxSharedStrings: 1000 } }), residue(/stringhe condivise/));
  assert.throws(() => parseXlsx(book(sst(3000)), { id: "s", limits: { maxSharedStringChars: 5000 } }), residue(/stringhe condivise/));
  assert.throws(() => parseXlsx(book(sst(10, `<si><t>${"x".repeat(400000)}`)), { id: "s", limits: { maxPendingBytes: 64 * 1024, streamChunkBytes: 8192 } }), residue(/stringa condivisa/));
  // entro i tetti: identico
  assert.equal(parseXlsx(book(sst(3000)), { id: "s" }).sections[0].tables[0].headers[0], "stringa 0");
});

test("lettura a flusso di una voce: stesse difese della lettura intera (rapporto, dimensione dichiarata falsa, dati corrotti) senza far cadere il processo", () => {
  const data = Buffer.from("<a>" + "x".repeat(300000) + "</a>");
  const z = openZip(makeZip([{ name: "a.xml", data }]));
  assert.deepEqual(Buffer.concat([...z.stream("a.xml", { chunkBytes: 4096 })]), data);
  const bomb = openZip(makeZip([{ name: "b.xml", data: Buffer.alloc(4 * 1024 * 1024, 0x41) }]));
  assert.throws(() => [...bomb.stream("b.xml")], (e) => e instanceof ZipError && /rapporto di compressione/.test(e.message));
  const real = makeZip([{ name: "a.xml", data: Buffer.from("y".repeat(50000)) }]);
  const patch = (usize) => { const b = Buffer.from(real); b.writeUInt32LE(usize, 22); const cd = b.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); b.writeUInt32LE(usize, cd + 24); return b; };
  assert.throws(() => [...openZip(patch(100)).stream("a.xml")], (e) => e instanceof ZipError && /dimensione/.test(e.message));
  assert.throws(() => [...openZip(patch(60000)).stream("a.xml")], (e) => e instanceof ZipError && /dimensione/.test(e.message));
  // dati deflate corrotti: ZipError, non un'asserzione nativa di zlib
  const comp = deflateRawSync(Buffer.from("z".repeat(20000) + "fine"));
  const bad = makeZip([{ name: "c.xml", data: Buffer.from("z".repeat(20000) + "fine") }]);
  const i = bad.indexOf(comp.subarray(0, 8));
  bad.fill(0xff, i, i + Math.min(comp.length, 40));
  assert.throws(() => [...openZip(bad).stream("c.xml", { chunkBytes: 7 })], (e) => e instanceof ZipError);
});
