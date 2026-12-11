// Parser delle e-mail Outlook .msg (Compound File OLE2, [MS-OXMSG]) — ciclo 1 (10/12/2026): 14 .msg nel corpus ENEL
// finivano nel residuo «Compound File diverso da una cartella Excel», con le decisioni datate che contengono.
// Nessuna dipendenza: legge le proprietà del messaggio (__substg1.0_<ID><TIPO> e __properties_version1.0), compone un
// messaggio RFC 5322 equivalente (mittente, destinatari, data, oggetto, corpo testuale, allegati per nome) e lo passa a
// parseEmail: thread, messaggi citati, decisioni e allegati si leggono come per un .eml.
//
//   parseMsg(buffer, { id, title?, source? }) → documento normalizzato (format "msg", parser "parse-msg")
//     corpo: PR_BODY (1000) o, se vuoto, PR_HTML (1013, binario nella code page del messaggio) convertito in testo, o
//     PR_RTF_COMPRESSED (1009, [MS-OXRTFCP] LZFu/MELA) convertito in testo (i gruppi \* ignorabili, anche gli \htmltag
//     dell'HTML incapsulato, si saltano: resta il testo visibile);
//     data: «Date:» delle intestazioni di trasporto (007D), altrimenti PR_CLIENT_SUBMIT_TIME (0039) o
//     PR_MESSAGE_DELIVERY_TIME (0E06) in ISO 8601; allegati: PR_ATTACH_LONG_FILENAME (3707) o PR_ATTACH_FILENAME (3704)
//     elencati per nome nel thread; il loro contenuto lo estrae msgAttachments (perf-4) e harvest lo ingerisce come
//     documenti figli.
// CLI: node scripts/ingest/parse-msg.mjs --in <file.msg> [--id <id>] [--out <file.json>] [--json]
import { createHash } from "node:crypto";
import { readCfb, isCfb } from "./parse-xls.mjs";
import { parseEmail, htmlToText } from "./parse-email.mjs";
import { ParseError, sha256 } from "./lib/parsed.mjs";
import { runParserCli } from "./lib/cli.mjs";

const PT_STRING8 = "001E", PT_UNICODE = "001F", PT_BINARY = "0102";
const PT_SYSTIME = 0x0040;

// code page Windows → etichetta di TextDecoder (WHATWG); sconosciuta ⇒ windows-1252
function decoderLabel(cpid) {
  if (cpid === 65001) return "utf-8";
  if (cpid === 20127) return "utf-8";
  if (cpid === 874 || (cpid >= 1250 && cpid <= 1258)) return `windows-${cpid}`;
  if (cpid >= 28591 && cpid <= 28605) return `iso-8859-${cpid - 28590}`;
  if (cpid === 932) return "shift_jis";
  if (cpid === 936) return "gbk";
  if (cpid === 949) return "euc-kr";
  if (cpid === 950) return "big5";
  return "windows-1252";
}
const decodeCp = (bytes, cpid) => { try { return new TextDecoder(decoderLabel(cpid)).decode(bytes); } catch { return new TextDecoder("windows-1252").decode(bytes); } };

// __properties_version1.0: intestazione (32 byte nel messaggio di primo livello, 8 negli allegati) e voci da 16 byte
// { tag (tipo 16 bit, id 16 bit), flag, valore 8 byte }. Solo le proprietà a lunghezza fissa che servono qui.
function fixedProps(buf, header) {
  const out = new Map();
  if (!buf) return out;
  for (let off = header; off + 16 <= buf.length; off += 16) {
    const type = buf.readUInt16LE(off), id = buf.readUInt16LE(off + 2);
    if (type === PT_SYSTIME) out.set(id, buf.readBigUInt64LE(off + 8));
    else if (type === 0x0003) out.set(id, buf.readInt32LE(off + 8));
  }
  return out;
}
const fileTimeIso = (ft) => {
  if (typeof ft !== "bigint" || ft <= 0n) return null;
  const ms = Number(ft / 10000n) - 11644473600000;
  return Number.isFinite(ms) && ms > 0 && ms < 8.64e15 ? new Date(ms).toISOString() : null;
};

// [MS-OXRTFCP] §2.1.3.1: dizionario iniziale di 207 byte, finestra circolare di 4096, byte di controllo con 8 flag
// (LSB prima): 1 = riferimento big-endian (offset 12 bit, lunghezza 4 bit + 2; offset = posizione di scrittura ⇒ fine),
// 0 = letterale. "MELA" = non compresso.
const RTF_DICT = "{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}{\\f0\\fnil \\froman \\fswiss \\fmodern \\fscript \\fdecor MS Sans SerifSymbolArialTimes New RomanCourier{\\colortbl\\red0\\green0\\blue0\r\n\\par \\pard\\plain\\f0\\fs20\\b\\i\\u\\tab\\tx";
const RTF_MAX = 32 * 1024 * 1024;
export function decompressRtf(buf) {
  if (!buf || buf.length < 16) return null;
  const rawSize = buf.readUInt32LE(4), type = buf.readUInt32LE(8);
  if (rawSize > RTF_MAX) throw new ParseError(`corpo RTF dichiarato di ${rawSize} byte, oltre ${RTF_MAX}`, { residue: "unsupported" });
  if (type === 0x414c454d) return buf.subarray(16, 16 + rawSize);   // "MELA"
  if (type !== 0x75465a4c) return null;                              // non "LZFu"
  const dict = Buffer.alloc(4096);
  dict.write(RTF_DICT, 0, "latin1");
  let w = RTF_DICT.length;
  const out = Buffer.alloc(rawSize);
  let o = 0, p = 16;
  const end = Math.min(buf.length, 4 + buf.readUInt32LE(0));
  outer: while (p < end && o < rawSize) {
    const ctrl = buf[p++];
    for (let bit = 0; bit < 8 && p < end && o < rawSize; bit++) {
      if (ctrl & (1 << bit)) {
        if (p + 1 >= end) break outer;
        const ref = (buf[p] << 8) | buf[p + 1]; p += 2;
        const off = ref >> 4, len = (ref & 0xf) + 2;
        if (off === w) break outer;
        for (let i = 0; i < len && o < rawSize; i++) { const c = dict[(off + i) & 4095]; out[o++] = c; dict[w] = c; w = (w + 1) & 4095; }
      } else { const c = buf[p++]; out[o++] = c; dict[w] = c; w = (w + 1) & 4095; }
    }
  }
  return out.subarray(0, o);
}

// RTF → testo visibile: \par \line → a capo, \tab, \'hh nella code page (\ansicpg), \uN (con \ucN caratteri di ripiego
// saltati); si saltano i gruppi \* e le destinazioni che non sono testo (tabelle dei caratteri, colori, stili, info,
// immagini, oggetti, intestazioni e piè di pagina).
const RTF_SKIP = new Set(["fonttbl", "colortbl", "stylesheet", "info", "pict", "object", "header", "footer", "headerl", "headerr", "headerf", "footerl", "footerr", "footerf",
  "listtable", "listoverridetable", "rsidtbl", "generator", "themedata", "colorschememapping", "datastore", "latentstyles", "xmlnstbl", "filetbl", "revtbl", "pgdsctbl", "mmathPr", "fldinst", "bkmkstart", "bkmkend"]);
export function rtfToText(raw) {
  const s = Buffer.isBuffer(raw) ? raw.toString("latin1") : String(raw ?? "");
  let cp = 1252;
  const cpm = /\\ansicpg(\d+)/.exec(s.slice(0, 4096));
  if (cpm) cp = Number(cpm[1]);
  const stack = [];
  let st = { skip: false, uc: 1 };
  let out = "", bytes = [], pendingSkip = 0;
  const flush = () => { if (bytes.length) { if (!st.skip) out += decodeCp(Buffer.from(bytes), cp); bytes = []; } };
  const emit = (t) => { flush(); if (!st.skip) out += t; };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "{") { flush(); stack.push(st); st = { ...st }; if (stack.length > 512) break; continue; }
    if (ch === "}") { flush(); st = stack.pop() ?? { skip: false, uc: 1 }; pendingSkip = 0; continue; }
    if (ch === "\r" || ch === "\n") continue;
    if (ch !== "\\") { if (pendingSkip > 0) { pendingSkip--; continue; } emit(ch); continue; }
    const nx = s[i + 1];
    if (nx === undefined) break;
    if (nx === "'") { const h = parseInt(s.substr(i + 2, 2), 16); i += 3; if (pendingSkip > 0) { pendingSkip--; continue; } if (Number.isFinite(h) && !st.skip) bytes.push(h); continue; }
    if (nx === "*") { st.skip = true; i += 1; continue; }
    if (nx === "\\" || nx === "{" || nx === "}") { emit(nx); i += 1; continue; }
    if (nx === "~") { emit(" "); i += 1; continue; }
    if (nx === "_") { emit("-"); i += 1; continue; }
    if (nx === "-") { i += 1; continue; }
    if (nx === "\r" || nx === "\n") { emit("\n"); i += 1; continue; }
    const m = /^([a-zA-Z]{1,32})(-?\d{1,10})? ?/.exec(s.slice(i + 1, i + 48));
    if (!m) { i += 1; continue; }
    i += m[0].length;
    const word = m[1], arg = m[2] === undefined ? null : Number(m[2]);
    if (RTF_SKIP.has(word)) { flush(); st.skip = true; continue; }
    if (word === "par" || word === "line" || word === "sect" || word === "page" || word === "row") emit("\n");
    else if (word === "tab" || word === "cell") emit("\t");
    else if (word === "uc" && arg !== null) st.uc = arg;
    else if (word === "u" && arg !== null) { emit(String.fromCharCode(arg < 0 ? arg + 65536 : arg)); pendingSkip = st.uc; }
    else if (word === "emdash") emit("—"); else if (word === "endash") emit("–"); else if (word === "bullet") emit("•");
    else if (word === "lquote") emit("‘"); else if (word === "rquote") emit("’"); else if (word === "ldblquote") emit("“"); else if (word === "rdblquote") emit("”");
  }
  flush();
  return out.replace(/[ \t ]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
}

const oneLine = (s) => String(s ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
const safeName = (s) => oneLine(s).replace(/["\\;]/g, "_");

// perf-4 (punto 8b): allegati estratti come documenti figli. Un messaggio incorporato (allegato con metodo 5) è lo
// storage __substg1.0_3701000D dentro lo storage dell'allegato: si legge con lo stesso parser dal Compound File del padre
// (opzione `embedded` = percorso dello storage con «/» finale; __properties_version1.0 con 24 byte d'intestazione).
//   msgAttachments(buffer, { embedded? }) → [{ storage, index, name, method, kind: file|message|other, data?, embedded?,
//     size, sha256, problem? }] in ordine di storage; problem = perché non si estrae (riferimento esterno, oggetto OLE,
//     stream oltre il tetto del Compound File, senza contenuto)
// Tetti (harvest li applica, ATTACH_LIMITS): profondità 3 (messaggio → allegato → messaggio incorporato → …), 200
// allegati per messaggio, 64 MB per allegato (anche il tetto di uno stream del Compound File), 256 MB per messaggio.
export const ATTACH_LIMITS = Object.freeze({ maxDepth: 3, maxAttachments: 200, maxBytes: 64 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024 });
const EMBEDDED = "__substg1.0_3701000D";
const CFB_OPTS = Object.freeze({ maxStreamBytes: 64 * 1024 * 1024, skipOversized: true });
const ATTACH_RE = /^(__attach_version1\.0_#[0-9A-Fa-f]{8})\//;
const METHOD_PROBLEM = {
  2: "allegato per riferimento a un file esterno (metodo 2): il contenuto non è nel messaggio",
  3: "allegato per riferimento a un file esterno (metodo 3): il contenuto non è nel messaggio",
  4: "allegato per riferimento a un file esterno (metodo 4): il contenuto non è nel messaggio",
  6: "allegato oggetto OLE incorporato (metodo 6): non estraibile come file",
  7: "allegato per collegamento web (metodo 7): il contenuto non è nel messaggio",
};

function msgView(buffer, embedded) {
  if (!isCfb(buffer)) throw new ParseError("non è un Compound File (OLE2): un .msg di Outlook lo è", { residue: "unsupported" });
  const { paths, oversized } = readCfb(buffer, CFB_OPTS);
  const root = embedded ? String(embedded).replace(/\/?$/, "/") : "";
  if (root && ![...paths.keys()].some((k) => k.startsWith(root))) throw new ParseError(`messaggio incorporato assente nel .msg (${root})`, { residue: "unsupported" });
  const props = fixedProps(paths.get(`${root}__properties_version1.0`), root ? 24 : 32);
  const cpid = props.get(0x3ffd) ?? props.get(0x3fde) ?? 1252;   // PR_MESSAGE_CODEPAGE, PR_INTERNET_CPID
  const str = (pid, base = root) => {
    const u = paths.get(`${base}__substg1.0_${pid}${PT_UNICODE}`);
    if (u) return u.toString("utf16le").replace(/\0+$/, "");
    const a = paths.get(`${base}__substg1.0_${pid}${PT_STRING8}`);
    return a ? decodeCp(a, cpid).replace(/\0+$/, "") : null;
  };
  // storage degli allegati di QUESTO messaggio (non quelli dei messaggi incorporati)
  const storages = [...new Set([...paths.keys(), ...oversized.keys()].filter((k) => k.startsWith(root)).map((k) => ATTACH_RE.exec(k.slice(root.length))?.[1]).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  return { paths, oversized, root, props, cpid, str, storages };
}

// impronta di uno storage (messaggio incorporato): percorsi relativi ordinati, lunghezze e byte di ogni stream
export function storageDigest(paths, root) {
  const h = createHash("sha256");
  for (const k of [...paths.keys()].filter((x) => x.startsWith(root)).sort()) {
    const d = paths.get(k);
    const len = Buffer.alloc(4);
    len.writeUInt32LE(d.length);
    h.update(k.slice(root.length)).update("\0").update(len).update(d);
  }
  return `sha256:${h.digest("hex")}`;
}

const fileName = (s) => oneLine(s).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/^[.\s]+|[.\s]+$/g, "").slice(0, 120);

export function msgAttachments(buffer, { embedded = null } = {}) {
  const v = msgView(buffer, embedded);
  return v.storages.map((storage, index) => {
    const base = `${v.root}${storage}/`;
    const rawName = v.str("3707", base) ?? v.str("3704", base) ?? v.str("3001", base);
    const method = fixedProps(v.paths.get(`${base}__properties_version1.0`), 8).get(0x3705) ?? null;
    const inner = `${base}${EMBEDDED}/`;
    if ([...v.paths.keys()].some((k) => k.startsWith(inner))) {
      const subject = v.str("0037", inner);
      let name = fileName(rawName ?? subject ?? "") || `messaggio-${index + 1}`;
      if (!/\.msg$/i.test(name)) name += ".msg";
      const keys = [...v.paths.keys()].filter((k) => k.startsWith(inner));
      return { storage, index, name, method, kind: "message", embedded: inner, size: keys.reduce((a, k) => a + v.paths.get(k).length, 0), sha256: storageDigest(v.paths, inner) };
    }
    const name = fileName(rawName ?? "") || `allegato-${index + 1}`;
    const bin = v.paths.get(`${base}__substg1.0_37010102`);
    if (bin) return { storage, index, name, method, kind: "file", data: bin, size: bin.length, sha256: sha256(bin) };
    const big = v.oversized.get(`${base}__substg1.0_37010102`);
    if (big !== undefined) return { storage, index, name, method, kind: "file", size: big, sha256: null, problem: `allegato di ${Math.round(big / 1048576)} MB oltre il limite di ${CFB_OPTS.maxStreamBytes / 1048576} MB per stream del .msg` };
    return { storage, index, name, method, kind: "other", size: 0, sha256: null, problem: METHOD_PROBLEM[method] ?? "allegato senza contenuto nel messaggio (nessun dato binario né messaggio incorporato)" };
  });
}

export function parseMsg(buffer, { id, title, source = null, embedded = null } = {}) {
  const { paths, root, props, str, cpid, storages } = msgView(buffer, embedded);
  const msgClass = str("001A") ?? "";
  if (msgClass && !/^IPM\./i.test(msgClass) && !/^REPORT\./i.test(msgClass)) throw new ParseError(`Compound File .msg con classe ${oneLine(msgClass).slice(0, 40)} (non un messaggio)`, { residue: "unsupported" });
  const subject = oneLine(str("0037") ?? "");
  const senderName = oneLine(str("0C1A") ?? str("0042") ?? "");
  const senderAddr = [str("5D01"), str("0C1F"), str("0065"), str("5D02")].map(oneLine).find((a) => a && a.includes("@")) ?? "";
  const to = oneLine(str("0E04") ?? "");
  const cc = oneLine(str("0E03") ?? "");
  const transport = str("007D") ?? "";
  const hdrDate = /^Date:[ \t]*(.+(?:\r?\n[ \t]+.+)*)/im.exec(transport)?.[1];
  const date = hdrDate ? oneLine(hdrDate) : fileTimeIso(props.get(0x0039)) ?? fileTimeIso(props.get(0x0e06));
  // corpo: testo semplice; se vuoto, l'HTML (binario nella code page del messaggio, o Unicode) convertito in testo
  let body = str("1000") ?? "";
  if (!body.trim()) {
    const htmlBin = paths.get(`${root}__substg1.0_1013${PT_BINARY}`);
    const html = htmlBin ? decodeCp(htmlBin, cpid) : str("1013");
    if (html) body = htmlToText(html);
  }
  if (!body.trim()) {
    const rtf = decompressRtf(paths.get(`${root}__substg1.0_1009${PT_BINARY}`));
    if (rtf?.length) body = rtfToText(rtf);
  }
  body = body.replace(/\r\n?/g, "\n");
  const attachments = storages.map((storage) => {
    const name = str("3707", `${root}${storage}/`) ?? str("3704", `${root}${storage}/`) ?? str("3001", `${root}${storage}/`);
    return { storage, name: name ? safeName(name) : null };
  });
  const names = attachments.map((a) => a.name).filter(Boolean);
  const digest = root ? storageDigest(paths, root) : sha256(buffer);
  // messaggio RFC 5322 equivalente: parseEmail ne legge il thread come per un .eml
  const from = senderName && senderAddr ? `${senderName} <${senderAddr}>` : senderName || senderAddr || "(mittente non indicato)";
  const head = [`From: ${from}`, ...(to ? [`To: ${to}`] : []), ...(cc ? [`Cc: ${cc}`] : []), ...(date ? [`Date: ${date}`] : []), `Subject: ${subject || "(senza oggetto)"}`, "MIME-Version: 1.0"];
  let text;
  if (!names.length) text = [...head, "Content-Type: text/plain; charset=utf-8", "", body].join("\n");
  else {
    const b = `jvc-msg-${digest.slice(7, 23)}`;
    text = [...head, `Content-Type: multipart/mixed; boundary="${b}"`, "", `--${b}`, "Content-Type: text/plain; charset=utf-8", "", body, "",
      ...names.flatMap((n) => [`--${b}`, `Content-Type: application/octet-stream; name="${n}"`, `Content-Disposition: attachment; filename="${n}"`, "", ""]), `--${b}--`, ""].join("\n");
  }
  const doc = parseEmail(Buffer.from(text, "utf8"), { id, title, source });
  doc.format = "msg";
  doc.meta.parser = "parse-msg";
  doc.meta.sha256 = digest;
  if (attachments.length > names.length) (doc.warnings ??= []).push(`${attachments.length - names.length} allegati senza nome nel .msg`);
  return doc;
}

export const parse = parseMsg;
runParserCli(import.meta.url, { name: "parse-msg", ext: ".msg", parse: parseMsg });
