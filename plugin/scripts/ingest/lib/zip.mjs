// Lettore ZIP minimo (WP09a, §19.8): directory centrale, voci `stored` (0) e `deflate` (8) con
// zlib.inflateRawSync. Condiviso da DOCX, XLSX e PPTX. Nessuna dipendenza esterna.
//
//   openZip(buffer, limits?) → { names[], has(name), read(name) → Buffer, text(name) → string (utf8, senza BOM) }
//   ZipError: archivio non leggibile o rifiutato.
//   LIMITS: difese contro archivi ostili (revisione di sicurezza di WP09a-A: le dimensioni dell'intestazione
//     sono dichiarate da chi scrive il file, non ci si fida):
//     maxEntryBytes  64 MB   una voce dichiarata o decompressa oltre il tetto ⇒ rifiutata
//     maxTotalBytes  256 MB  somma dei byte decompressi letti da un archivio ⇒ oltre, rifiuto
//     maxEntries     10.000  voci nella directory centrale
//     maxRatio       200     rapporto dichiarato non compresso/compresso, sulle voci oltre ratioFloorBytes (1 MB)
//     inflateRawSync riceve maxOutputLength = min(dimensione dichiarata, tetto): una dichiarazione falsa per
//     difetto tronca l'uscita e la lunghezza effettiva ≠ dichiarata ⇒ ZipError; nomi con "..", assoluti o con
//     unità (C:) ⇒ ZipError all'apertura (il lettore non estrae su disco, ma non accetta archivi così).
// Limiti dichiarati: niente ZIP64 (archivi > 4 GB o > 65535 voci), niente voci cifrate, solo i metodi 0 e 8.
//
// 10/12/2026 (perf-4, punto 8a): stream(name, { chunkBytes }) → generatore di Buffer decompressi a pezzi (mai la voce
// intera in memoria): i fogli xlsx ENEL con una voce oltre 64 MB (fino a 630 MB) finivano nel residuo «voce troppo
// grande». Stesse difese di read (voce cifrata, metodo, rapporto di compressione prima di decomprimere, uscita mai oltre
// la dimensione dichiarata, lunghezza finale = dichiarata, dati corrotti ⇒ ZipError) con tetti propri, perché la memoria
// non cresce con la voce: maxStreamEntryBytes (2 GB per voce) e maxStreamTotalBytes (4 GB per archivio).
import { inflateRawSync, deflateRawSync, createInflateRaw, constants as Z } from "node:zlib";
import { inflateRawJs, InflateError } from "./inflate.mjs";

export class ZipError extends Error { constructor(m) { super(m); this.name = "ZipError"; } }

export const LIMITS = Object.freeze({
  maxEntryBytes: 64 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  maxEntries: 10000,
  maxRatio: 200,
  ratioFloorBytes: 1024 * 1024,
  maxStreamEntryBytes: 2048 * 1024 * 1024,
  maxStreamTotalBytes: 4096 * 1024 * 1024,
  streamChunkBytes: 1024 * 1024,
});

// Decompressione deflate raw sincrona a pezzi. Node 24 non ha un'API pubblica sincrona e incrementale (documentazione di
// zlib: inflateRawSync decomprime in un colpo, InflateRaw è uno stream asincrono; le funzioni «Iterable Compression»
// sono sperimentali, dietro --experimental-stream-iter, da Node 25.9, e senza deflate raw). Due motori:
//   "native"   l'handle nativo di un InflateRaw come lo usa zlib.js per le chiamate sincrone (writeSync + _writeState),
//              senza chiuderlo fra un pezzo e l'altro (API interne di Node: nativeChunks);
//   "fallback" solo API pubbliche e codice nostro: le voci entro LIMITS.maxEntryBytes con inflateRawSync in un colpo
//              (come read), quelle oltre con inflateRawJs (lib/inflate.mjs, deflate in JavaScript, a pezzi) —
//              stessi byte, memoria limitata anche senza le interne.
// pa-1, punto 4: il motore si sceglie una volta per processo, al primo uso (inflateBackend): l'handle nativo si usa solo se
// c'è e supera una prova su dati noti (decompressione a pezzi piccoli identica a inflateRawSync, errore di zlib
// intercettato su dati corrotti); altrimenti il ripiego. Prima il ripiego scattava solo per un handle assente e, oltre i
// 64 MB, mandava il file al residuo. Coperto da test/ingest/xlsx-stream.test.mjs e test/ingest/inflate.test.mjs.
let BACKEND = null;
export const chooseInflateBackend = (make = createInflateRaw) => (probeNative(make) ? "native" : "fallback");
export const inflateBackend = () => (BACKEND ??= chooseInflateBackend());
// solo per i test: "native" | "fallback" | "js" (sempre inflateRawJs, anche per le voci piccole) | null (si riprova)
export const _setInflateBackend = (b) => { BACKEND = b; };

export function* inflateRawChunks(data, { outBytes = LIMITS.streamChunkBytes, maxOutput = Infinity, inBytes = 1 << 20, wholeMax = LIMITS.maxEntryBytes } = {}) {
  const b = inflateBackend();
  if (b === "native") yield* nativeChunks(data, { outBytes, maxOutput, inBytes });
  else yield* fallbackChunks(data, { outBytes, maxOutput, wholeMax: b === "js" ? -1 : wholeMax });
}

// ripiego con sole API pubbliche: entro wholeMax (dimensione dichiarata) inflateRawSync con maxOutputLength = dichiarata,
// poi a pezzi; oltre (o con dimensione ignota) inflateRawJs. Errori come ZipError con i motivi del motore nativo.
export function* fallbackChunks(data, { outBytes = LIMITS.streamChunkBytes, maxOutput = Infinity, wholeMax = LIMITS.maxEntryBytes } = {}) {
  const step = Math.max(1, outBytes | 0);
  if (maxOutput <= wholeMax) {
    let out;
    try { out = inflateRawSync(data, { maxOutputLength: Math.max(1, maxOutput) }); }
    catch (err) { throw new ZipError(err?.code === "ERR_BUFFER_TOO_LARGE" ? `uscita oltre la dimensione dichiarata (${maxOutput} byte)` : `dati compressi non validi: ${err?.message ?? err}`); }
    for (let i = 0; i < out.length; i += step) yield out.subarray(i, i + step);
    return;
  }
  try {
    yield* inflateRawJs(data, { outBytes: step, maxOutput });
  } catch (err) {
    if (err instanceof InflateError) throw new ZipError(/dichiarata/.test(err.message) ? err.message : `dati compressi non validi: ${err.message}`);
    throw err;
  }
}

// prova del motore nativo su dati noti (pochi ms): pezzi d'ingresso e d'uscita piccoli (il ciclo di writeSync passa più
// volte da uscita piena e da ingresso consumato), stessa uscita di inflateRawSync, poi un flusso corrotto che deve dare
// ZipError. make: solo per i test (un InflateRaw senza handle o con un handle che non funziona ⇒ false). Uscita limitata
// (maxOutput) anche nella prova: un handle che non avanza non gira all'infinito.
export function probeNative(make = createInflateRaw) {
  try {
    const plain = Buffer.from(Array.from({ length: 3000 }, (_, i) => `riga ${i} ${(i * 7919) % 1000} ${"xyz".repeat(i % 5)}\n`).join(""));
    const packed = deflateRawSync(plain);
    const got = Buffer.concat([...nativeChunks(packed, { outBytes: 4096, inBytes: 1024, maxOutput: plain.length, make, strict: true })]);
    if (!got.equals(plain)) return false;
    try { for (const _ of nativeChunks(Buffer.from([0xff, 0xff, 0xff, 0xff]), { maxOutput: 65536, make, strict: true })) { /* deve fallire */ } } catch (e) { return e instanceof ZipError; }
    return false;
  } catch { return false; }
}

class NoNative extends Error {}
function* nativeChunks(data, { outBytes = LIMITS.streamChunkBytes, maxOutput = Infinity, inBytes = 1 << 20, make = createInflateRaw, strict = false } = {}) {
  const z = make();
  const handle = z._handle;
  const state = z._writeState;
  if (typeof handle?.writeSync !== "function" || !(state?.length >= 2)) {
    z.close?.();
    if (strict) throw new NoNative();
    yield* fallbackChunks(data, { outBytes, maxOutput });
    return;
  }
  let failure = null;
  handle.onerror = (message, errno) => { failure = new ZipError(`dati compressi non validi: ${message} (${errno})`); };
  const out = Buffer.allocUnsafe(Math.max(64, outBytes));
  let produced = 0;
  try {
    for (let off = 0; off < data.length || (off === 0 && data.length === 0);) {
      const len = Math.min(inBytes, data.length - off);
      const flush = off + len >= data.length ? Z.Z_FINISH : Z.Z_NO_FLUSH;
      let availIn = len, inOff = off;
      for (;;) {
        handle.writeSync(flush, data, inOff, availIn, out, 0, out.length);
        if (failure) throw failure;
        const availOut = state[0], left = state[1];
        const have = out.length - availOut;
        if (have) {
          produced += have;
          if (produced > maxOutput) throw new ZipError(`uscita oltre la dimensione dichiarata (${maxOutput} byte)`);
          yield Buffer.from(out.subarray(0, have));
        }
        inOff += availIn - left;
        availIn = left;
        if (availOut !== 0) break;   // uscita non piena: l'ingresso del pezzo è consumato (o il flusso è finito)
      }
      off += len;
      if (len === 0) break;
    }
  } finally {
    handle.onerror = () => {};
    z.close();
  }
}

const BOM_RE = new RegExp("^" + String.fromCharCode(0xfeff));
const EOCD = 0x06054b50;
const CDH = 0x02014b50;
const LFH = 0x04034b50;

function findEocd(buf) {
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) if (buf.readUInt32LE(i) === EOCD) return i;
  return -1;
}

export function isZip(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf.readUInt32LE(0) === LFH;
}

const unsafeName = (name) => /(^|\/)\.\.(\/|$)/.test(name) || name.startsWith("/") || /^[A-Za-z]:/.test(name);

export function openZip(buf, limits = {}) {
  const L = { ...LIMITS, ...limits };
  if (!Buffer.isBuffer(buf)) throw new ZipError("atteso un Buffer");
  const e = findEocd(buf);
  if (e < 0) throw new ZipError("firma di fine directory centrale assente: non è un archivio ZIP");
  const count = buf.readUInt16LE(e + 10);
  const cdSize = buf.readUInt32LE(e + 12);
  const cdOff = buf.readUInt32LE(e + 16);
  if (count === 0xffff || cdOff === 0xffffffff || cdSize === 0xffffffff) throw new ZipError("ZIP64 non supportato");
  if (count > L.maxEntries) throw new ZipError(`troppe voci nell'archivio (${count} > ${L.maxEntries})`);
  if (cdOff + cdSize > buf.length) throw new ZipError("directory centrale oltre la fine del file");
  const entries = new Map();
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CDH) throw new ZipError(`voce ${i} della directory centrale non valida`);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const rawName = buf.subarray(p + 46, p + 46 + nlen);
    const name = (flags & 0x800 ? rawName.toString("utf8") : rawName.toString("latin1")).replace(/\\/g, "/");
    if (unsafeName(name)) throw new ZipError(`nome di voce con attraversamento di percorso o assoluto: ${name}`);
    entries.set(name, { name, flags, method, csize, usize, lho });
    p += 46 + nlen + xlen + clen;
  }
  let total = 0;
  let streamed = 0;
  const entryOf = (name) => {
    const en = entries.get(name);
    if (!en) throw new ZipError(`voce assente: ${name}`);
    if (en.flags & 1) throw new ZipError(`voce cifrata: ${name}`);
    return en;
  };
  const checkRatio = (name, en) => {
    if (en.usize > L.ratioFloorBytes && en.usize / Math.max(1, en.csize) > L.maxRatio) {
      throw new ZipError(`rapporto di compressione sospetto per ${name} (${Math.round(en.usize / Math.max(1, en.csize))}:1 > ${L.maxRatio}:1)`);
    }
  };
  const dataOf = (name, en) => {
    const h = en.lho;
    if (h + 30 > buf.length || buf.readUInt32LE(h) !== LFH) throw new ZipError(`intestazione locale non valida: ${name}`);
    const start = h + 30 + buf.readUInt16LE(h + 26) + buf.readUInt16LE(h + 28);
    if (start + en.csize > buf.length) throw new ZipError(`dati della voce oltre la fine del file: ${name}`);
    return buf.subarray(start, start + en.csize);
  };
  // a pezzi: la memoria non cresce con la voce (tetti propri, più alti di quelli della lettura intera)
  function* stream(name, { chunkBytes = L.streamChunkBytes } = {}) {
    const en = entryOf(name);
    if (en.usize > L.maxStreamEntryBytes) throw new ZipError(`voce troppo grande anche a flusso: ${name} (${en.usize} byte dichiarati > ${L.maxStreamEntryBytes})`);
    if (streamed + en.usize > L.maxStreamTotalBytes) throw new ZipError(`archivio oltre il tetto di ${L.maxStreamTotalBytes} byte decompressi a flusso`);
    checkRatio(name, en);
    const data = dataOf(name, en);
    const step = Math.max(1, chunkBytes | 0);
    let got = 0;
    if (en.method === 0) {
      if (data.length !== en.usize) throw new ZipError(`dimensione di ${name} diversa da quella dichiarata (${data.length} ≠ ${en.usize})`);
      for (let i = 0; i < data.length; i += step) { got += Math.min(step, data.length - i); yield data.subarray(i, i + step); }
    } else if (en.method === 8) {
      try {
        for (const c of inflateRawChunks(data, { outBytes: step, maxOutput: en.usize })) { got += c.length; yield c; }
      } catch (err) {
        if (err instanceof ZipError) throw new ZipError(`decompressione rifiutata per ${name}: ${/dichiarata/.test(err.message) ? "dimensione oltre quella dichiarata" : err.message}`);
        throw err;
      }
    } else throw new ZipError(`metodo di compressione ${en.method} non supportato (${name})`);
    if (got !== en.usize) throw new ZipError(`dimensione di ${name} diversa da quella dichiarata (${got} ≠ ${en.usize})`);
    streamed += got;
  }
  const read = (name) => {
    const en = entryOf(name);
    if (en.usize > L.maxEntryBytes) throw new ZipError(`voce troppo grande: ${name} (${en.usize} byte dichiarati > ${L.maxEntryBytes})`);
    if (total + en.usize > L.maxTotalBytes) throw new ZipError(`archivio oltre il tetto di ${L.maxTotalBytes} byte decompressi`);
    checkRatio(name, en);
    const data = dataOf(name, en);
    let out;
    if (en.method === 0) out = Buffer.from(data);
    else if (en.method === 8) {
      try { out = inflateRawSync(data, { maxOutputLength: Math.max(1, Math.min(en.usize, L.maxEntryBytes)) }); }
      catch (err) { throw new ZipError(`decompressione rifiutata per ${name}: ${err.code === "ERR_BUFFER_TOO_LARGE" ? "uscita oltre la dimensione dichiarata" : err.message}`); }
    } else throw new ZipError(`metodo di compressione ${en.method} non supportato (${name})`);
    if (out.length !== en.usize) throw new ZipError(`dimensione di ${name} diversa da quella dichiarata (${out.length} ≠ ${en.usize})`);
    total += out.length;
    return out;
  };
  return {
    names: [...entries.keys()],
    has: (name) => entries.has(name),
    size: (name) => entries.get(name)?.usize ?? null,
    read,
    stream,
    text: (name) => read(name).toString("utf8").replace(BOM_RE, ""),
  };
}
