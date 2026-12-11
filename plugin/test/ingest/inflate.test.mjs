// Punti aperti pa-1, punto 4: la lettura a flusso delle voci ZIP (fogli xlsx oltre 64 MB) usa le API interne di zlib
// (handle nativo di InflateRaw: writeSync, _writeState, onerror), perché Node 24 non ha un'API pubblica sincrona e
// incrementale. Requisiti: un controllo, una volta per processo, che usa l'handle solo se c'è e funziona (altrimenti il
// ripiego); un ripiego con sole API pubbliche e codice nostro (inflateRawSync entro 64 MB, inflate JavaScript a pezzi
// oltre) con la stessa uscita byte per byte, provato forzandolo. Dati sintetici (nessun dato reale).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync, inflateRawSync, constants as Z } from "node:zlib";
import { inflateRawJs, InflateError } from "../../scripts/ingest/lib/inflate.mjs";
import { openZip, ZipError, probeNative, chooseInflateBackend, inflateBackend, _setInflateBackend, fallbackChunks } from "../../scripts/ingest/lib/zip.mjs";
import { parseXlsx } from "../../scripts/ingest/parse-xlsx.mjs";
import { makeZip } from "../helpers/zip-write.mjs";

after(() => _setInflateBackend(null));

function rng(seed) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32); }
const r0 = rng(42);
const randomBytes = (n) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = Math.floor(r0() * 256); return b; };
const text = (n) => Buffer.from(Array.from({ length: n }, (_, i) => `<row r="${i}"><c t="s"><v>${(i * 7919) % 5000}</v></c><c><v>${i % 97}.5</v></c> nota ${"àèì€😀"[i % 5]} ${i % 13 ? "aperto" : "chiuso"}</row>`).join(""));
// distanze lunghe: un blocco ripetuto a ~31 KB di distanza (vicino al limite della finestra di 32 KB)
const farRepeat = () => { const a = randomBytes(31000); return Buffer.concat([a, randomBytes(1500), a.subarray(0, 20000), Buffer.alloc(70000, 0x61)]); };
const SAMPLES = { vuoto: Buffer.alloc(0), unByte: Buffer.from("x"), testo: text(4000), casuale: randomBytes(200000), lontano: farRepeat(), ripetuto: Buffer.alloc(300000, 0x7a) };
const VARIANTS = [{ level: 0 }, { level: 1 }, { level: 6 }, { level: 9 }, { strategy: Z.Z_FILTERED }, { strategy: Z.Z_HUFFMAN_ONLY }, { strategy: Z.Z_RLE }, { strategy: Z.Z_FIXED }, { windowBits: 9 }, { level: 9, memLevel: 1 }];
const all = (gen) => { const parts = [...gen]; return { buf: Buffer.concat(parts), sizes: parts.map((p) => p.length) }; };

test("inflateRawJs: stessi byte di zlib.inflateRawSync su blocchi memorizzati, fissi e dinamici, ogni livello e strategia, a pezzi di ogni dimensione", () => {
  let n = 0;
  for (const [name, plain] of Object.entries(SAMPLES)) {
    for (const opt of VARIANTS) {
      const packed = deflateRawSync(plain, opt);
      assert.deepEqual(inflateRawSync(packed), plain);
      for (const outBytes of [1, 7, 4096, 1 << 20]) {
        if (outBytes === 1 && plain.length > 5000) continue;   // un pezzo per byte solo sui campioni piccoli (tempo)
        const { buf, sizes } = all(inflateRawJs(packed, { outBytes }));
        assert.ok(buf.equals(plain), `${name} ${JSON.stringify(opt)} pezzi da ${outBytes}`);
        assert.ok(sizes.slice(0, -1).every((s) => s === outBytes), "pezzi pieni salvo l'ultimo");
        n++;
      }
    }
  }
  assert.ok(n > 150);
});

test("inflateRawJs su dati corrotti o troncati: errore quando zlib dà errore, stessa uscita quando zlib la accetta (confronto differenziale)", () => {
  const r = rng(7);
  const bases = [deflateRawSync(text(300)), deflateRawSync(text(300), { strategy: Z.Z_FIXED }), deflateRawSync(randomBytes(3000), { level: 0 }), deflateRawSync(farRepeat().subarray(0, 40000), { level: 9 })];
  const run = (fn) => { try { return { ok: fn() }; } catch (e) { return { err: e }; } };
  let errors = 0, same = 0;
  const check = (bad, what) => {
    const z = run(() => inflateRawSync(bad));
    const j = run(() => Buffer.concat([...inflateRawJs(bad, { outBytes: 1000 })]));
    if (z.err) { assert.ok(j.err instanceof InflateError, `${what}: zlib «${z.err.message}», JavaScript ${j.err ? j.err.message : "nessun errore"}`); errors++; } else { assert.ok(j.ok?.equals(z.ok), `${what}: zlib accetta, JavaScript ${j.err ? j.err.message : "uscita diversa"}`); same++; }
  };
  for (const [k, base] of bases.entries()) {
    for (let i = 0; i < 400; i++) {
      const bad = Buffer.from(base);
      const at = Math.floor(r() * bad.length);
      bad[at] ^= 1 << Math.floor(r() * 8);
      check(bad, `flusso ${k}, bit cambiato al byte ${at}`);
    }
    for (const cut of [0, 1, 2, 5, Math.floor(base.length / 2), base.length - 1]) check(base.subarray(0, cut), `flusso ${k} troncato a ${cut} byte`);
  }
  assert.ok(errors > 100 && same > 10, `errori ${errors}, accettati ${same}`);
  // byte dopo il blocco finale: ignorati, come zlib
  const plain = text(50);
  assert.ok(Buffer.concat([...inflateRawJs(Buffer.concat([deflateRawSync(plain), Buffer.from("resto")]))]).equals(inflateRawSync(Buffer.concat([deflateRawSync(plain), Buffer.from("resto")]))));
});

test("inflateRawJs: uscita oltre maxOutput ⇒ errore «oltre la dimensione dichiarata» (bomba di decompressione fermata a pezzi)", () => {
  const packed = deflateRawSync(Buffer.alloc(5 * 1024 * 1024, 0x41));
  assert.throws(() => { for (const _ of inflateRawJs(packed, { outBytes: 65536, maxOutput: 1024 * 1024 })) { /* consuma */ } }, (e) => e instanceof InflateError && /dichiarata/.test(e.message));
  assert.equal(all(inflateRawJs(packed, { maxOutput: 5 * 1024 * 1024 })).buf.length, 5 * 1024 * 1024);
});

test("controllo del motore: l'handle nativo si usa solo se c'è e supera la prova; senza handle o con un handle che non funziona ⇒ ripiego", () => {
  assert.equal(probeNative(), true, "su questo Node l'handle nativo funziona");
  assert.equal(chooseInflateBackend(), "native");
  assert.equal(inflateBackend(), "native");
  const noHandle = () => ({ close() {} });
  const silent = () => ({ _handle: { writeSync() {}, onerror: null }, _writeState: new Uint32Array(2), close() {} });   // non avanza mai
  const thrower = () => ({ _handle: { writeSync() { throw new TypeError("firma cambiata"); } }, _writeState: new Uint32Array(2), close() {} });
  const oldState = () => ({ _handle: { writeSync() {} }, _writeState: undefined, close() {} });
  for (const make of [noHandle, silent, thrower, oldState]) {
    assert.equal(probeNative(make), false, make.name);
    assert.equal(chooseInflateBackend(make), "fallback", make.name);
  }
});

test("ripiego forzato: zip.stream con i tre motori (nativo, ripiego con inflateRawSync entro il tetto, inflate JavaScript) dà gli stessi byte e le stesse difese", () => {
  const data = text(20000);
  const zip = makeZip([{ name: "a.xml", data }]);
  const comp = deflateRawSync(Buffer.from("z".repeat(20000) + "fine"));
  const bad = makeZip([{ name: "c.xml", data: Buffer.from("z".repeat(20000) + "fine") }]);
  const i = bad.indexOf(comp.subarray(0, 8));
  bad.fill(0xff, i, i + Math.min(comp.length, 40));
  const real = makeZip([{ name: "a.xml", data: Buffer.from("y".repeat(50000)) }]);
  const patch = (usize) => { const b = Buffer.from(real); b.writeUInt32LE(usize, 22); const cd = b.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); b.writeUInt32LE(usize, cd + 24); return b; };
  try {
    for (const backend of ["native", "fallback", "js"]) {
      _setInflateBackend(backend);
      for (const chunkBytes of [1000, 65536, 1 << 20]) assert.ok(Buffer.concat([...openZip(zip).stream("a.xml", { chunkBytes })]).equals(data), `${backend}, pezzi da ${chunkBytes}`);
      assert.throws(() => [...openZip(bad).stream("c.xml", { chunkBytes: 7 })], (e) => e instanceof ZipError, backend);
      assert.throws(() => [...openZip(patch(100)).stream("a.xml")], (e) => e instanceof ZipError && /dimensione/.test(e.message), backend);
      assert.throws(() => [...openZip(patch(60000)).stream("a.xml")], (e) => e instanceof ZipError && /dimensione/.test(e.message), backend);
    }
  } finally { _setInflateBackend(null); }
  // ripiego oltre il tetto della lettura intera: a pezzi con inflate JavaScript (wholeMax piccolo al posto dei 64 MB)
  const packed = deflateRawSync(data);
  const parts = [...fallbackChunks(packed, { outBytes: 4096, maxOutput: data.length, wholeMax: 1024 })];
  assert.ok(Buffer.concat(parts).equals(data));
  assert.ok(parts.length > 10 && parts.slice(0, -1).every((p) => p.length === 4096), "a pezzi, mai la voce intera");
});

const WB = `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Dati" sheetId="1" r:id="rId1"/></sheets></workbook>`;
const RELS = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`;
function sheet(n) {
  const rows = [`<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>Nota</t></is></c></row>`];
  for (let i = 2; i <= n; i++) rows.push(`<row r="${i}"><c r="A${i}" t="s"><v>${2 + (i % 3)}</v></c><c r="B${i}"><v>${i * 1.5}</v></c><c r="C${i}" t="inlineStr"><is><t>riga ${i} €😀 ${i % 7 ? "sì" : "no"}</t></is></c></row>`);
  return `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows.join("")}</sheetData><mergeCells count="1"><mergeCell ref="A1:A1"/></mergeCells></worksheet>`;
}
const SST = `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Città</t></si><si><r><t>Prezzo </t></r><r><t>€</t></r></si><si><t>Roma</t></si><si><t>Perù &amp; Ñandú</t></si><si><t>中文</t></si></sst>`;

test("parse-xlsx con il ripiego forzato: documento normalizzato identico a quello del motore nativo (foglio intero e campionato, pezzi piccoli)", () => {
  const buf = makeZip([{ name: "xl/workbook.xml", data: WB }, { name: "xl/_rels/workbook.xml.rels", data: RELS }, { name: "xl/worksheets/sheet1.xml", data: sheet(6000) }, { name: "xl/sharedStrings.xml", data: SST }]);
  const cases = [{}, { streamChunkBytes: 333 }, { maxRows: 900, headRows: 300, maxFullEntryBytes: 0, streamChunkBytes: 4096 }];
  try {
    _setInflateBackend("native");
    const ref = cases.map((limits) => parseXlsx(buf, { id: "f", limits }));
    assert.equal(ref[0].sections[0].tables[0].rows.length, 5999);
    assert.ok(ref[2].sections[0].tables[0].sample, "il terzo caso è campionato");
    for (const backend of ["fallback", "js"]) {
      _setInflateBackend(backend);
      cases.forEach((limits, k) => assert.deepEqual(parseXlsx(buf, { id: "f", limits }), ref[k], `${backend} ${JSON.stringify(limits)}`));
    }
  } finally { _setInflateBackend(null); }
});
