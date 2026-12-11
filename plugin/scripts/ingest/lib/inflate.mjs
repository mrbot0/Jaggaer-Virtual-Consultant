// Inflate (RFC 1951, deflate «raw») in JavaScript, sincrono e a pezzi: il ripiego della lettura a flusso di zip.mjs
// quando l'handle nativo di zlib non è utilizzabile (pa-1, punto 4: Node 24 non ha un'API pubblica sincrona e
// incrementale — inflateRawSync decomprime in un colpo, le classi InflateRaw sono stream asincroni). Nessuna dipendenza.
//
//   inflateRawJs(data, { outBytes = 1 MB, maxOutput = Infinity }) → generatore di Buffer (pezzi di outBytes, l'ultimo
//     più corto; ogni pezzo è una copia), stessi byte di zlib.inflateRawSync per ogni flusso valido.
//   InflateError: dati non validi (con il motivo di zlib: tipo di blocco, lunghezze dei codici, codice, distanza oltre
//     l'inizio dei dati), fine inattesa dei dati, uscita oltre maxOutput. Le regole di validità sono quelle di zlib
//     (inftrees.c/inflate.c): insiemi di codici sovrascritti mai; incompleti solo con un solo codice di lunghezza 1 per
//     letterali/lunghezze e distanze; nessuna distanza: ammessa se il blocco non ne usa; fine del flusso al blocco finale
//     (i byte che seguono si ignorano, come inflateRawSync).
// Memoria: finestra di 32 KB + max(pezzo d'uscita, 64 KB), indipendente dalla dimensione del flusso.

export class InflateError extends Error { constructor(m) { super(m); this.name = "InflateError"; } }

const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CLORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const HIST = 32768;   // finestra di deflate
const FAST = 10;      // bit della tabella di consultazione diretta; i codici più lunghi (rari) si decodificano bit per bit

// Codice di Huffman canonico dalle lunghezze: counts/symbols (decodifica bit per bit, come puff di zlib) più una tabella
// diretta sui primi FAST bit (voce = simbolo << 4 | lunghezza; 0 = codice più lungo di FAST bit o assente).
// kind: "codes" (lunghezze dei codici), "lens" (letterali/lunghezze), "dists" (distanze) — le regole di zlib.
function huffman(lengths, n, kind) {
  const counts = new Uint16Array(16);
  for (let s = 0; s < n; s++) counts[lengths[s]]++;
  counts[0] = 0;
  let max = 0;
  for (let len = 15; len > 0; len--) if (counts[len]) { max = len; break; }
  let left = 1;
  for (let len = 1; len <= 15; len++) {
    left = (left << 1) - counts[len];
    if (left < 0) throw new InflateError(`insieme di ${kind === "codes" ? "lunghezze dei codici" : kind === "lens" ? "letterali/lunghezze" : "distanze"} non valido (sovrascritto)`);
  }
  if (max > 0 && left > 0 && (kind === "codes" || max !== 1)) throw new InflateError(`insieme di ${kind === "codes" ? "lunghezze dei codici" : kind === "lens" ? "letterali/lunghezze" : "distanze"} non valido (incompleto)`);
  if (max === 0 && kind !== "dists") throw new InflateError(`insieme di ${kind === "codes" ? "lunghezze dei codici" : "letterali/lunghezze"} vuoto`);
  const offs = new Uint16Array(16);
  for (let len = 1; len < 15; len++) offs[len + 1] = offs[len] + counts[len];
  const symbols = new Uint16Array(n);
  for (let s = 0; s < n; s++) if (lengths[s]) symbols[offs[lengths[s]]++] = s;
  // tabella diretta: codici canonici assegnati in ordine di lunghezza e simbolo, bit invertiti (deflate li scrive dal
  // più significativo nel flusso letto dal meno significativo)
  const fast = new Uint16Array(1 << FAST);
  let code = 0, k = 0;
  for (let len = 1; len <= FAST; len++) {
    for (let i = 0; i < counts[len]; i++, k++) {
      let rev = 0;
      for (let b = 0, c = code; b < len; b++, c >>= 1) rev = (rev << 1) | (c & 1);
      const entry = (symbols[k] << 4) | len;
      for (let f = rev; f < 1 << FAST; f += 1 << len) fast[f] = entry;
      code++;
    }
    code <<= 1;
  }
  return { counts, symbols, fast };
}

const FIXED_L = (() => { const l = new Uint8Array(288); l.fill(8, 0, 144); l.fill(9, 144, 256); l.fill(7, 256, 280); l.fill(8, 280, 288); return huffman(l, 288, "lens"); })();
const FIXED_D = (() => { const l = new Uint8Array(32).fill(5); return huffman(l, 32, "dists"); })();

export function* inflateRawJs(data, { outBytes = 1 << 20, maxOutput = Infinity } = {}) {
  const src = data;
  const end = src.length;
  let pos = 0, bitbuf = 0, bitcnt = 0;
  const chunk = Math.max(1, outBytes | 0);
  // buffer d'uscita: almeno HIST byte di storia prima di op (finestra delle distanze) e spazio per almeno un pezzo; i
  // pezzi si emettono da ep appena pieni, la storia si sposta in testa solo quando il buffer è pieno (non a ogni pezzo)
  const out = Buffer.allocUnsafe(HIST + Math.max(chunk, 1 << 16));
  let op = HIST, ep = HIST;   // op: prossima uscita; ep: inizio dell'uscita non ancora emessa
  let mark = Math.min(ep + chunk, out.length);   // a op === mark si emette (o si sposta la storia)
  let total = 0;          // byte prodotti (emessi + in corso)
  const eof = () => new InflateError("fine inattesa dei dati compressi");
  // almeno n bit nel buffer (n ≤ 24), se l'ingresso li ha; oltre la fine i bit mancanti valgono 0 (chi li consuma controlla)
  const fill = (n) => { while (bitcnt < n && pos < end) { bitbuf |= src[pos++] << bitcnt; bitcnt += 8; } };
  const bits = (n) => {
    if (!n) return 0;
    fill(n);
    if (bitcnt < n) throw eof();
    const v = bitbuf & ((1 << n) - 1);
    bitbuf >>>= n; bitcnt -= n;
    return v;
  };
  const decode = (h) => {
    fill(FAST);
    const e = h.fast[bitbuf & ((1 << FAST) - 1)];
    if (e) {
      const len = e & 15;
      if (len > bitcnt) throw eof();
      bitbuf >>>= len; bitcnt -= len;
      return e >> 4;
    }
    // codice più lungo di FAST bit (o assente): decodifica canonica bit per bit
    let code = 0, first = 0, index = 0;
    for (let len = 1; len <= 15; len++) {
      code |= bits(1);
      const count = h.counts[len];
      if (code - count < first) return h.symbols[index + (code - first)];
      index += count; first += count; first <<= 1; code <<= 1;
    }
    throw new InflateError("codice non valido nei dati compressi");
  };
  // op ha raggiunto mark: si emettono i pezzi pieni (copie) e, a buffer pieno, si tengono in testa solo la storia (le
  // ultime HIST uscite) e l'uscita non ancora emessa
  function* drain() {
    while (op - ep >= chunk) { yield Buffer.from(out.subarray(ep, ep + chunk)); ep += chunk; }
    if (op === out.length) {
      const s = Math.min(ep, op - HIST);
      out.copyWithin(0, s, op);
      op -= s; ep -= s;
    }
    mark = Math.min(ep + chunk, out.length);
  }
  const grow = (n) => { total += n; if (total > maxOutput) throw new InflateError(`uscita oltre la dimensione dichiarata (${maxOutput} byte)`); };
  const lengths = new Uint8Array(320);
  let last = 0;
  do {
    last = bits(1);
    const type = bits(2);
    if (type === 0) {
      // blocco memorizzato: al confine di byte (i byte interi già nel buffer di bit si restituiscono all'ingresso)
      bitbuf >>>= bitcnt & 7; bitcnt -= bitcnt & 7;
      pos -= bitcnt >> 3; bitbuf = 0; bitcnt = 0;
      if (pos + 4 > end) throw eof();
      const len = src[pos] | (src[pos + 1] << 8), nlen = src[pos + 2] | (src[pos + 3] << 8);
      pos += 4;
      if (len !== (~nlen & 0xffff)) throw new InflateError("lunghezze del blocco memorizzato non valide");
      if (pos + len > end) throw eof();
      grow(len);
      let left = len;
      while (left) {
        const n = Math.min(left, mark - op);
        src.copy(out, op, pos, pos + n);
        op += n; pos += n; left -= n;
        if (op === mark) yield* drain();
      }
      continue;
    }
    let lt, dt;
    if (type === 1) { lt = FIXED_L; dt = FIXED_D; } else if (type === 2) {
      const nlen = bits(5) + 257, ndist = bits(5) + 1, ncode = bits(4) + 4;
      if (nlen > 286 || ndist > 30) throw new InflateError("troppi simboli di lunghezza o distanza");
      lengths.fill(0, 0, 19);
      for (let i = 0; i < ncode; i++) lengths[CLORDER[i]] = bits(3);
      const ct = huffman(lengths, 19, "codes");
      lengths.fill(0);
      for (let i = 0; i < nlen + ndist;) {
        const sym = decode(ct);
        if (sym < 16) { lengths[i++] = sym; continue; }
        let rep, val = 0;
        if (sym === 16) { if (i === 0) throw new InflateError("ripetizione di lunghezza senza lunghezza precedente"); val = lengths[i - 1]; rep = 3 + bits(2); } else if (sym === 17) rep = 3 + bits(3);
        else rep = 11 + bits(7);
        if (i + rep > nlen + ndist) throw new InflateError("ripetizione di lunghezza oltre il numero di simboli");
        while (rep--) lengths[i++] = val;
      }
      if (!lengths[256]) throw new InflateError("codice di fine blocco assente");
      lt = huffman(lengths, nlen, "lens");
      dt = huffman(lengths.subarray(nlen, nlen + ndist), ndist, "dists");
    } else throw new InflateError("tipo di blocco non valido");
    for (;;) {
      const sym = decode(lt);
      if (sym < 256) {
        grow(1);
        out[op++] = sym;
        if (op === mark) yield* drain();
        continue;
      }
      if (sym === 256) break;
      const li = sym - 257;
      if (li >= 29) throw new InflateError("codice di letterale/lunghezza non valido");
      let len = LBASE[li] + bits(LEXT[li]);
      const ds = decode(dt);
      if (ds >= 30) throw new InflateError("codice di distanza non valido");
      const dist = DBASE[ds] + bits(DEXT[ds]);
      if (dist > total) throw new InflateError("distanza oltre l'inizio dei dati");
      grow(len);
      while (len) {
        const n = Math.min(len, mark - op);
        // copia byte per byte (le sovrapposizioni, dist < len, ripetono gli ultimi byte come vuole deflate)
        for (let i = 0; i < n; i++, op++) out[op] = out[op - dist];
        len -= n;
        if (op === mark) yield* drain();
      }
    }
  } while (!last);
  if (op > ep) yield Buffer.from(out.subarray(ep, op));
}
