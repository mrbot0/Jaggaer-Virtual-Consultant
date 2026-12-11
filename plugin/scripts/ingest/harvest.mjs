// Harvest (§19.8, §34.2 "/kb ingest <cartella>"): percorre una cartella, riconosce il formato di ogni file
// dall'estensione e dai byte iniziali (magic), lo passa al parser giusto e scrive il documento normalizzato in
// _inbox/<scope>/parsed/<docId>.json + il manifesto _inbox/<scope>/parsed/_manifest.json. I formati
// sconosciuti sono ELENCATI (residuo unsupported con motivo), mai indovinati.
//
//   detectFormat(path, head) → { parser, format } | { residue: { class, reason } } | { sidecar: true }
//   parseFile(path, { id, relPath, buffer?, mtime?, parserOpts?, meta? }) → { doc } | { residue }
//   expandMsg({ file, rel, buf, embedded?, depth, mtime, idOf, limits, skip?, onChild }) → { error? }: allegati di un .msg
//   harvest(input, { root, scope = "XSC", customer?, write = true, onFile?, onParsed?, maxFileBytes?, attachLimits?, redaction? }) → { manifest[], docs[], stats }
//   harvestAsync(input, { ...come harvest, jobs, docTimeoutMs?, workerHeapMb?, oomRetry? }) → Promise dello stesso risultato
//     (perf-4, punto 7: lettura dei file in un pool di worker_threads, accettazione in ordine nel thread principale ⇒ stesse
//     uscite; worker caduto o oltre il tempo ⇒ quel file è residuo deferred con worker_error, gli altri proseguono; pa-1,
//     punto 3: worker senza memoria ⇒ il file si rilegge una volta in serie nel thread principale, worker_retry: "oom")
//   parseEntry({ file, rel, id, buf, limits?, redactor? }) → esito serializzato di un file (il compito del worker)
//     onParsed(doc, entry, docR?): ogni documento passa subito al chiamante e docs[] resta vuoto (ingest in flusso);
//     file illeggibili, oltre maxFileBytes (256 MB) e sottocartelle illeggibili → residuo con motivo (read_error)
//     manifest[i]: { path, doc_id, format, parser, status: parsed|residue|sidecar, sha256, size, residue?, duplicate_of?, parser_error?, ms }
//     parser_error: eccezione inattesa del parser (difetto, non formato): il test sul corpus ne esige zero
//     i file con lo stesso sha256 di un file già visto → residuo duplicate (duplicate_of)
//     perf-4 (punto 8b): gli allegati di un .msg (file e messaggi incorporati) sono documenti figli subito dopo il padre:
//     path «<padre>/<allegato>», parent, depth (1 = allegato del file), attachment { index, name, method }; stessi parser,
//     stessi duplicati per impronta, tetti attachLimits (ATTACH_LIMITS di parse-msg) e fallimenti come residuo con motivo
// CLI: node scripts/ingest/harvest.mjs --input <cartella> --root <workspace> [--scope XSC] [--customer ACME] [--dry-run] [--json]
import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, relative, extname, basename } from "node:path";
import { createHash } from "node:crypto";
import { getHeapStatistics } from "node:v8";
import { isMain } from "../lib/is-main.mjs";
import { parseArgs, fail } from "../lib/args.mjs";
import { SCOPES } from "../kb/codes.mjs";
import { docIdFor, ParseError } from "./lib/parsed.mjs";
import { workspacePaths, ensureWorkspace, assertOutsidePlugin, PolicyError } from "./lib/paths.mjs";
export { PolicyError };
import { residueEntry, writeResidue } from "./residue.mjs";
import { isZip, ZipError } from "./lib/zip.mjs";
import { parseDocx } from "./parse-docx.mjs";
import { parseXlsx } from "./parse-xlsx.mjs";
import { parsePptx } from "./parse-pptx.mjs";
import { parsePdf } from "./parse-pdf.mjs";
import { parseXls, isCfb } from "./parse-xls.mjs";
import { parseXsd } from "./parse-xsd.mjs";
import { parseSpec } from "./parse-spec.mjs";
import { parseConfigExport } from "./parse-config-export.mjs";
import { parseScreenshot, imageInfo } from "./parse-screenshots.mjs";
import { parseTranscript, looksLikeTranscript } from "./parse-transcript.mjs";
import { parseEmail, looksLikeEmail } from "./parse-email.mjs";
import { parseMsg, msgAttachments, ATTACH_LIMITS } from "./parse-msg.mjs";
import { parseText, parseCsv, parseHtml, decodeText } from "./parse-text.mjs";
import { makeUnitRedactor, ingestionProfile, knownCustomers, redactDoc, redactPath } from "./redact.mjs";
import { secretEnv } from "../chrome/redact.mjs";
import { createPool, WorkerFailure } from "./pool.mjs";

export class UsageError extends Error { constructor(m) { super(m); this.name = "UsageError"; } }

export const PARSERS = { docx: parseDocx, xlsx: parseXlsx, pptx: parsePptx, pdf: parsePdf, xls: parseXls, xsd: parseXsd, spec: parseSpec,
  "config-export": parseConfigExport, image: parseScreenshot, transcript: parseTranscript, email: parseEmail, msg: parseMsg, text: parseText, csv: parseCsv, html: parseHtml };

const SYSTEM_FILES = /^(thumbs\.db|desktop\.ini|\.ds_store|ehthumbs\.db|~\$.*|\._.*)$/i;
const ARCHIVES = new Set([".zip", ".7z", ".rar", ".tar", ".gz", ".tgz"]);
const IMAGES = new Set([".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp"]);

function xmlRoot(text) {
  const m = /<([A-Za-z_][\w:.-]*)[\s>/]/.exec(text.replace(/<\?[\s\S]*?\?>/g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/<!DOCTYPE[^>[]*(\[[\s\S]*?\])?>/i, ""));
  return m ? m[1].replace(/^[^:]*:/, "") : null;
}

export function detectFormat(path, head) {
  const name = basename(path);
  const ext = extname(name).toLowerCase();
  if (/\.(ocr\.txt|layout\.json)$/i.test(name)) return { sidecar: true };
  if (SYSTEM_FILES.test(name)) return { residue: { class: "irrelevant", reason: "file di sistema (miniature, impostazioni della cartella)" } };
  if (ARCHIVES.has(ext)) return { residue: { class: "deferred", reason: `archivio compresso (${ext}): estrarlo in una cartella e rilanciare harvest su quella` } };
  if (ext === ".snag") return { residue: { class: "unsupported", reason: "formato proprietario Snagit: esportare l'immagine in PNG (e produrne il sidecar OCR)" } };
  if ([".doc", ".ppt", ".dot", ".pps"].includes(ext)) return { residue: { class: "deferred", reason: `formato binario Office 97-2003 (${ext}) non leggibile senza dipendenze: salvarlo come ${ext === ".doc" || ext === ".dot" ? ".docx" : ".pptx"}` } };
  const zip = isZip(head);
  if ([".docx", ".docm", ".dotx"].includes(ext) && zip) return { parser: "docx", format: "docx" };
  if ([".xlsx", ".xlsm", ".xltx"].includes(ext) && zip) return { parser: "xlsx", format: "xlsx" };
  if ([".pptx", ".ppsx", ".potx"].includes(ext) && zip) return { parser: "pptx", format: "pptx" };
  if (ext === ".pdf" || head.subarray(0, 5).toString("latin1") === "%PDF-") return { parser: "pdf", format: "pdf" };
  if (isCfb(head)) {
    if (ext === ".xls" || ext === ".xlt") return { parser: "xls", format: "xls" };
    // 10/12/2026 (ciclo 1): le e-mail Outlook .msg sono Compound File (prima: residuo «diverso da una cartella Excel:
    // salvarlo in formato Office Open XML», consiglio impossibile per un .msg); per gli altri il motivo nomina l'estensione
    if (ext === ".msg") return { parser: "msg", format: "msg" };
    return { residue: { class: "deferred", reason: `Compound File OLE2 (${ext || "senza estensione"}) di un formato Office 97-2003 non supportato: salvarlo in formato Office Open XML (.docx, .xlsx, .pptx) o in PDF` } };
  }
  if (IMAGES.has(ext) || imageInfo(head)) return { parser: "image", format: "image" };
  if (ext === ".xsd") return { parser: "xsd", format: "xsd" };
  if (ext === ".wsdl") return { parser: "spec", format: "wsdl" };
  if (ext === ".vtt" || ext === ".srt") return { parser: "transcript", format: ext.slice(1) };
  if (ext === ".eml") return { parser: "email", format: "eml" };
  if (ext === ".csv" || ext === ".tsv") return { parser: "csv", format: "csv" };
  if (ext === ".htm" || ext === ".html" || ext === ".xhtml") return { parser: "html", format: "html" };
  if (zip) return { residue: { class: "unsupported", reason: "contenitore ZIP con estensione non riconosciuta" } };
  // testo: controlla che sia davvero testo (niente byte nulli nei primi 4 KB salvo UTF-16 con BOM)
  const bomU16 = (head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff);
  if (!bomU16 && head.subarray(0, 4096).includes(0)) return { residue: { class: "unsupported", reason: `formato binario non riconosciuto${ext ? ` (${ext})` : " (senza estensione)"}` } };
  const text = decodeText(head);
  const t = text.replace(/^\s+/, "");
  if (ext === ".json" || ext === ".yaml" || ext === ".yml") {
    if (/"openapi"|"swagger"|^openapi:|^swagger:|"\$schema"|"properties"\s*:/m.test(text)) return { parser: "spec", format: ext === ".json" ? "json" : "yaml" };
    return ext === ".json" ? { parser: "config-export", format: "json" } : { parser: "text", format: "yaml" };
  }
  if (t.startsWith("<")) {
    const root = xmlRoot(text);
    if (root === "schema") return { parser: "xsd", format: "xsd" };
    if (root === "definitions" || root === "description") return { parser: "spec", format: "wsdl" };
    if (root && /^html$/i.test(root)) return { parser: "html", format: "html" };
    if (root) return { parser: "config-export", format: "xml" };
  }
  if ([".txt", ".md", ".log", ".text", ""].includes(ext) || ext.length > 5 || /^\.[^.]*\s/.test(ext)) {
    if (looksLikeEmail(text)) return { parser: "email", format: "eml" };
    if (looksLikeTranscript(text)) return { parser: "transcript", format: "txt" };
    return { parser: "text", format: /\.md$/i.test(ext) ? "md" : "txt" };
  }
  return { residue: { class: "unsupported", reason: `formato non riconosciuto (${ext})` } };
}

// perf-4 (punto 8b): per un allegato il percorso non esiste su disco: mtime (del .msg padre), parserOpts (embedded per un
// messaggio incorporato, letto dal buffer del padre) e meta (dimensione, impronta e padre dell'allegato) arrivano dal chiamante
export function parseFile(path, { id, relPath, buffer = null, mtime, parserOpts = null, meta = null }) {
  const buf = buffer ?? readFileSync(path);
  const det = detectFormat(path, buf.subarray(0, 65536));
  if (det.sidecar) return { sidecar: true };
  // 10/12/2026 (ciclo 1): un .docx di 0 byte («Nuovo Documento di Microsoft Word.docx») finiva in «formato non
  // riconosciuto (.docx)», un .txt vuoto in «file di testo vuoto»: il motivo dice cosa è successo, per ogni estensione
  if (buf.length === 0 && det.residue?.class !== "irrelevant") return { residue: { class: "irrelevant", reason: "file vuoto (0 byte): niente da ingerire" }, format: null };
  if (det.residue) return { residue: det.residue, format: null };
  // giro 1 (M9): data del file come ripiego dichiarato per la data di un export (meta.date_source = "mtime")
  if (mtime === undefined) {
    mtime = null;
    try { mtime = statSync(path).mtime; } catch { /* buffer senza file */ }
  }
  try {
    const doc = PARSERS[det.parser](buf, { id, source: relPath, path, mtime, ...(parserOpts ?? {}) });
    doc.meta = { ...(doc.meta ?? {}), source: relPath, size: meta?.size ?? buf.length, sha256: doc.meta?.sha256 ?? meta?.sha256 ?? `sha256:${createHash("sha256").update(buf).digest("hex")}`, ...(meta?.parent ? { parent: meta.parent } : {}) };
    return { doc, parser: det.parser, format: det.format };
  } catch (e) {
    if (e instanceof ParseError) return { residue: { class: e.residue ?? "unsupported", reason: e.reason ?? e.message }, parser: det.parser, format: det.format };
    if (e instanceof ZipError) return { residue: { class: "unsupported", reason: `archivio ZIP rifiutato: ${e.message}` }, parser: det.parser, format: det.format };
    // giro 1 (I4): un'eccezione inattesa è un DIFETTO del parser, non un formato illeggibile: marcata parser_error
    return { residue: { class: "unsupported", reason: `errore del parser ${det.parser}: ${e?.name ?? "Error"}: ${e?.message ?? e}` }, parser: det.parser, format: det.format, parser_error: true };
  }
}

// onError(dir, err): una sottocartella illeggibile è saltata e segnalata (la radice illeggibile resta un errore)
export function* walkFiles(dir, onError = null, depth = 0) {
  let list;
  try { list = readdirSync(dir, { withFileTypes: true }); } catch (e) { if (!onError || depth === 0) throw e; onError(dir, e); return; }
  for (const e of list.sort((a, b) => a.name.localeCompare(b.name))) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (!e.name.startsWith(".") && e.name !== "_inbox" && e.name !== "node_modules") yield* walkFiles(p, onError, depth + 1); }
    else if (e.isFile()) yield p;
  }
}

// perf-4 (punto 8b): allegati di un .msg come documenti figli, in ordine di storage, letti dagli stessi parser. Funzione
// senza scritture: onChild(child, r) li riceve uno alla volta e restituisce la voce del manifesto se il figlio è un
// documento letto e tenuto (un .msg tenuto espande a sua volta i suoi allegati: messaggio incorporato o .msg allegato),
// altrimenti null; skip(child) = true evita di leggere un allegato che sarà comunque un duplicato (stesso esito).
//   child: { rel, id, parent, depth, attachment: { index, name, method }, size, sha256, residue?, ms }
//   tetti (limits, default ATTACH_LIMITS): profondità, numero di allegati per messaggio, byte per allegato, byte di
//   allegati per messaggio (contati in ordine sugli allegati estratti, indipendenti dai duplicati)
export function expandMsg({ file, rel, buf, embedded = null, depth = 0, mtime = null, idOf, limits = ATTACH_LIMITS, skip = null, onChild }) {
  let list;
  try { list = msgAttachments(buf, { embedded }); } catch (e) { return { error: `allegati del messaggio non letti (${e?.reason ?? e?.message ?? e})` }; }
  const used = new Set();
  const mb = (n) => Math.round(n / 1048576);
  let total = 0;
  for (const a of list) {
    let name = a.name;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = a.name.replace(/(\.[^.]*)?$/, (ext) => `~${n}${ext}`);
    used.add(name.toLowerCase());
    const crel = `${rel}/${name}`, cfile = `${file}/${name}`, cdepth = depth + 1;
    const t0 = Date.now();
    const child = { rel: crel, id: idOf(crel), parent: rel, depth: cdepth, attachment: { index: a.index, name: a.name, method: a.method }, size: a.size, sha256: a.sha256 };
    if (cdepth > limits.maxDepth) child.residue = { class: "deferred", reason: `allegato a profondità ${cdepth}, oltre il limite di ${limits.maxDepth} livelli di messaggi annidati: estrarlo e ingerirlo a parte` };
    else if (a.index >= limits.maxAttachments) child.residue = { class: "deferred", reason: `allegato n. ${a.index + 1}, oltre il limite di ${limits.maxAttachments} allegati per messaggio: estrarlo e ingerirlo a parte` };
    else if (a.problem) child.residue = { class: "unsupported", reason: a.problem };
    else if (a.kind === "file" && a.size > limits.maxBytes) child.residue = { class: "unsupported", reason: `allegato di ${mb(a.size)} MB oltre il limite di ${mb(limits.maxBytes)} MB per allegato: estrarlo e ingerirlo a parte` };
    else if (a.kind === "file" && total + a.size > limits.maxTotalBytes) child.residue = { class: "deferred", reason: `allegati del messaggio oltre il limite complessivo di ${mb(limits.maxTotalBytes)} MB: estrarre questo e ingerirlo a parte` };
    let r = null;
    if (!child.residue) {
      if (a.kind === "file") total += a.size;
      if (!skip?.(child)) {
        const meta = { size: a.size, sha256: a.sha256, parent: rel };
        r = a.kind === "message"
          ? parseFile(cfile, { id: child.id, relPath: crel, buffer: buf, mtime, parserOpts: { embedded: a.embedded }, meta })
          : parseFile(cfile, { id: child.id, relPath: crel, buffer: a.data, mtime, meta });
      }
    }
    child.ms = Date.now() - t0;
    const data = a.kind === "message" ? buf : a.data;
    a.data = null;
    const entry = onChild(child, r);
    if (entry && r?.doc && r.format === "msg") {
      const sub = expandMsg({ file: cfile, rel: crel, buf: data, embedded: a.kind === "message" ? a.embedded : null, depth: cdepth, mtime, idOf, limits, skip, onChild });
      if (sub.error) entry.warnings = [...(entry.warnings ?? []), sub.error];
    }
  }
  return {};
}

// 18/11/2026: tetto per file, come quelli dei parser (zip: 256 MB in totale; pdf: 256 MB di flussi): oltre, residuo senza
// leggerlo (un video di 3 GB nella cartella di progetto non va caricato in memoria solo per l'impronta)
export const MAX_FILE_BYTES = 256 * 1024 * 1024;

const SIDECAR_RE = /\.(ocr\.txt|layout\.json)$/i;

// Stato comune della harvest in serie e di quella con i worker (perf-4, punto 7): stessi controlli, stessa accettazione
// in ordine (duplicati, manifesto, documento normalizzato, onFile, onParsed), stesso manifesto finale.
// redaction: { profile, names } della pipeline (ingestFolder la passa: il documento redatto per parsed/ è lo stesso che la
// pipeline riusa, nessuna seconda redazione); senza, quella del livello del workspace.
function harvestState(input, { root, scope = "XSC", customer = null, write = true, onFile = null, onParsed = null, maxFileBytes = MAX_FILE_BYTES, attachLimits = null, redaction = null } = {}) {
  if (!existsSync(input) || !statSync(input).isDirectory()) throw new UsageError(`cartella di input assente: ${input}`);
  if (!SCOPES.has(scope)) throw new UsageError(`scope sconosciuto: ${scope}`);
  if (root && write) assertOutsidePlugin(root);   // giro 1 (M14)
  const paths = root ? workspacePaths({ root, customer }) : null;
  const outDir = paths ? join(paths.inbox(scope), "parsed") : null;
  if (write && paths) { ensureWorkspace(paths); mkdirSync(outDir, { recursive: true }); }
  // correzione mirata finale (T3): il documento normalizzato su disco (ingresso di scope-extractor) solo redatto, con le
  // regole delle unità (strict per il livello S); il documento restituito resta intero (la pipeline lo redige da sé)
  const cfg = paths ? (redaction ?? { profile: ingestionProfile({ level: paths.level, customer: paths.customer }), names: knownCustomers(paths.root).filter((c) => c !== paths.customer) }) : null;
  const redactor = cfg ? makeUnitRedactor({ profile: cfg.profile, names: cfg.names }) : null;
  const manifest = [];
  const docs = [];
  const seen = new Map();
  const residue = [];
  const limits = { ...ATTACH_LIMITS, ...(attachLimits ?? {}) };
  const idOf = (rel) => docIdFor(rel, redactor ? { redact: (s) => redactPath(redactor, s) } : {});
  const skip = (entry, t0) => { entry.ms = Date.now() - t0; residue.push(entry.residue); manifest.push(entry); if (onFile) onFile(entry); };
  // due file vuoti non sono «lo stesso contenuto»; i sidecar non sono mai duplicati
  const isDup = (rel, hash, size) => !!(size && hash && seen.has(hash) && !SIDECAR_RE.test(rel));
  // perf-4: l'esito di un file o di un allegato entra nel manifesto (duplicato per impronta, sidecar, residuo, documento
  // letto); r = null solo per un duplicato non letto. Un esito dai worker porta il documento e il documento redatto come
  // testo JSON (docJson, docRJson: lo stesso testo che si scriverebbe qui). Restituisce { doc, docR } per la pipeline.
  const settle = (entry, r, t0, over = null) => {
    const rel = entry.path;
    let out = null;
    if (over) Object.assign(entry, { status: "residue", format: null, parser: null, residue: residueEntry({ ...over, file: rel }) });
    else if (isDup(rel, entry.sha256, entry.size)) {
      Object.assign(entry, { status: "residue", format: null, parser: null, duplicate_of: seen.get(entry.sha256), residue: residueEntry({ class: "duplicate", reason: `stesso contenuto di ${seen.get(entry.sha256)}`, file: rel }) });
    } else if (r.sidecar) Object.assign(entry, { status: "sidecar", format: null, parser: null });
    else if (r.residue) Object.assign(entry, { status: "residue", format: r.format ?? null, parser: r.parser ?? null, residue: residueEntry({ ...r.residue, file: rel }), ...(r.parser_error ? { parser_error: true } : {}) });
    else {
      seen.set(entry.sha256, rel);
      const doc = r.doc ?? JSON.parse(r.docJson);
      Object.assign(entry, { status: "parsed", format: r.format, parser: r.parser, sections: doc.sections.length, warnings: doc.warnings ?? [], scanned: doc.scanned ?? false });
      let docR = null;
      const redacted = () => (docR ??= r.docRJson != null ? JSON.parse(r.docRJson) : redactDoc(doc, redactor));
      // un documento normalizzato non scrivibile (stringa JSON oltre il limite di V8, disco) non ferma la cartella: resta
      // in memoria per la pipeline, con l'avviso nel manifesto
      if (write && outDir) {
        try { writeFileSync(join(outDir, `${entry.doc_id}.json`), r.docRJson ?? JSON.stringify(redacted())); }
        catch (e) { entry.warnings = [...entry.warnings, `documento normalizzato non scritto in parsed/ (${e?.code ?? e?.message ?? e})`]; entry.parsed_written = false; }
      }
      out = { doc, docR: redactor && onParsed ? redacted() : null };
    }
    if (entry.sha256 && !seen.has(entry.sha256) && entry.status !== "sidecar") seen.set(entry.sha256, rel);
    entry.ms = Date.now() - t0;
    if (entry.residue) residue.push(entry.residue);
    manifest.push(entry);
    if (onFile) onFile(entry);
    return out;
  };
  // 18/11/2026: con onParsed il documento passa subito alla pipeline e non resta in memoria (ENEL: 855 MB di documenti
  // normalizzati, oltre 2 GB di heap a metà harvest; una cartella più grande finiva in «heap out of memory» senza riepilogo)
  const emit = (res, entry) => { if (!res) return; if (onParsed) onParsed(res.doc, entry, res.docR); else docs.push(res.doc); };
  const dirError = (dir, e) => {
    const rel = relative(input, dir).replace(/\\/g, "/");
    skip({ path: `${rel}/`, doc_id: null, sha256: null, size: null, status: "residue", format: null, parser: null, read_error: true, residue: residueEntry({ class: "deferred", reason: `cartella illeggibile (${e?.code ?? e?.message ?? e}): i suoi file non sono stati letti`, file: `${rel}/` }) }, Date.now());
  };
  // lettura e impronta di un file: { file, rel, id, t0, buf, entry } oppure { t0, done: voce di residuo già pronta }
  const prepare = (file) => {
    const rel = relative(input, file).replace(/\\/g, "/");
    const t0 = Date.now();
    const id = idOf(rel);
    // 18/11/2026 (ciclo di bug fixing): un file illeggibile (aperto in esclusiva, segnaposto del cloud non scaricato, permessi,
    // sparito durante la lettura) o enorme fermava l'intera harvest con exit 2 (readFileSync fuori da ogni try; oltre 2 GB
    // ERR_FS_FILE_TOO_LARGE): ora è un residuo tracciato e la cartella prosegue
    let buf;
    try {
      const size = statSync(file).size;
      if (size > maxFileBytes) return { t0, done: { path: rel, doc_id: id, sha256: null, size, status: "residue", format: null, parser: null, residue: residueEntry({ class: "unsupported", reason: `file di ${Math.round(size / 1048576)} MB oltre il limite di ${Math.round(maxFileBytes / 1048576)} MB: dividerlo o esportarne la parte da ingerire`, file: rel }) } };
      buf = readFileSync(file);
    } catch (e) {
      return { t0, done: { path: rel, doc_id: id, sha256: null, size: null, status: "residue", format: null, parser: null, read_error: true, residue: residueEntry({ class: "deferred", reason: `file illeggibile (${e?.code ?? e?.message ?? e}): chiuso da un altro programma, non scaricato dal cloud o senza permessi; rilanciare quando è accessibile`, file: rel }) } };
    }
    const hash = `sha256:${createHash("sha256").update(buf).digest("hex")}`;
    return { file, rel, id, t0, buf, entry: { path: rel, doc_id: id, sha256: hash, size: buf.length } };
  };
  // la lettura in serie di un file preparato (anche il ripiego dei worker): parser, poi gli allegati di un .msg letto,
  // uno alla volta subito dopo il padre (in memoria un figlio per volta). buf null: duplicato certo di harvestAsync, che
  // il contenuto non serve (se non risultasse duplicato, parseFile rilegge il file)
  const acceptSync = (p) => {
    const { file, rel, id, t0, buf, entry } = p;
    const r = isDup(rel, entry.sha256, entry.size) ? null : parseFile(file, { id, relPath: rel, buffer: buf });
    emit(settle(entry, r, t0), entry);
    if (entry.status === "parsed" && entry.format === "msg") {
      let mtime = null;
      try { mtime = statSync(file).mtime; } catch { /* sparito dopo la lettura */ }
      const x = expandMsg({ file, rel, buf: buf ?? readFileSync(file), depth: 0, mtime, idOf, limits, skip: (c) => isDup(c.rel, c.sha256, c.size), onChild: (c, cr) => {
        const ce = childEntry(c);
        emit(settle(ce, cr, Date.now() - c.ms, c.residue ?? null), ce);
        return ce.status === "parsed" ? ce : null;
      } });
      if (x.error) entry.warnings = [...(entry.warnings ?? []), x.error];
    }
  };
  const finish = () => {
    const stats = {
      files: manifest.length,
      parsed: manifest.filter((m) => m.status === "parsed").length,
      residue: manifest.filter((m) => m.status === "residue").length,
      sidecars: manifest.filter((m) => m.status === "sidecar").length,
      by_format: manifest.reduce((a, m) => { const k = m.format ?? (extname(m.path).toLowerCase() || "(senza estensione)"); a[k] = (a[k] ?? 0) + 1; return a; }, {}),
    };
    if (write && outDir) {
      // su disco solo i nomi di file redatti (manifesto e residuo); il manifesto in memoria resta grezzo: ingest.mjs ne
      // ricava l'identità del documento (doc_key, §19.16)
      const rp = (s) => redactPath(redactor, s);
      const rr = (x) => (x ? { ...x, reason: rp(x.reason), ...(x.file ? { file: rp(x.file) } : {}) } : x);
      const files = manifest.map((m) => ({ ...m, path: rp(m.path), ...(m.parent ? { parent: rp(m.parent) } : {}), ...(m.attachment ? { attachment: { ...m.attachment, name: rp(m.attachment.name) } } : {}),
        ...(m.duplicate_of ? { duplicate_of: rp(m.duplicate_of) } : {}), ...(m.residue ? { residue: rr(m.residue) } : {}) }));
      writeFileSync(join(outDir, "_manifest.json"), JSON.stringify({ input: rp(basename(input)), scope, customer: customer ?? "STD", harvested_at: new Date().toISOString(), stats, files }, null, 1));
      if (residue.length) writeResidue(paths.inboxRoot, scope, "_harvest", residue.map(rr));
    }
    return { manifest, docs, stats, outDir };
  };
  return { cfg, limits, isDup, skip, settle, emit, dirError, prepare, acceptSync, finish };
}

const childEntry = (c) => ({ path: c.rel, doc_id: c.id, sha256: c.sha256, size: c.size, parent: c.parent, depth: c.depth, attachment: c.attachment });

// onParsed(doc, entry, docR): ogni documento letto passa alla pipeline appena scritto (docs[] resta vuoto); docR è il
// documento redatto già calcolato per parsed/ (con la redazione della pipeline: ingestDoc lo riusa)
export function harvest(input, opts = {}) {
  const h = harvestState(input, opts);
  for (const file of walkFiles(input, h.dirError)) {
    const p = h.prepare(file);
    if (p.done) h.skip(p.done, p.t0);
    else h.acceptSync(p);
  }
  return h.finish();
}

// perf-4 (punto 7): la lettura di un file nel worker — parser, allegati di un .msg (tutti: duplicati e sottoalberi da
// scartare li decide l'accettazione in ordine nel thread principale, con lo stesso esito della lettura in serie),
// documento e documento redatto come testo JSON. Se un documento non è serializzabile (stringa oltre il limite di V8)
// → { fallback }: il thread principale rilegge il file in serie, con l'esito di sempre.
export function parseEntry({ file, rel, id, buf, limits = ATTACH_LIMITS, redactor = null }) {
  const idOf = (x) => docIdFor(x, redactor ? { redact: (s) => redactPath(redactor, s) } : {});
  const pack = (r) => {
    if (!r) return null;
    if (r.sidecar) return { sidecar: true };
    if (r.residue) return { residue: r.residue, parser: r.parser ?? null, format: r.format ?? null, ...(r.parser_error ? { parser_error: true } : {}) };
    return { parser: r.parser, format: r.format, docJson: JSON.stringify(r.doc), docRJson: redactor ? JSON.stringify(redactDoc(r.doc, redactor)) : null };
  };
  try {
    const top = parseFile(file, { id, relPath: rel, buffer: buf });
    const out = { top: pack(top), children: [], error: null };
    if (top.doc && top.format === "msg") {
      let mtime = null;
      try { mtime = statSync(file).mtime; } catch { /* sparito dopo la lettura */ }
      const x = expandMsg({ file, rel, buf, depth: 0, mtime, idOf, limits, onChild: (c, cr) => {
        const rec = { child: c, r: pack(cr), warnings: [] };
        out.children.push(rec);
        return cr?.doc && cr.format === "msg" ? rec : null;   // un .msg figlio espande i suoi allegati; i suoi avvisi in rec
      } });
      out.error = x.error ?? null;
    }
    return out;
  } catch (e) {
    if (e instanceof RangeError) return { fallback: `${e.name}: ${e.message}` };
    throw e;
  }
}

// perf-4 (punto 7): tempo massimo della lettura di un file in un worker (allegati compresi) e tetto dell'heap di ogni
// worker. Memoria della harvest con i worker ≈ jobs × WORKER_HEAP_MB (al più) + nel thread principale i risultati in
// attesa dell'accettazione in ordine (al più 2 × jobs file letti: impronta, buffer e documento JSON; in tutto al più
// 8 × jobs voci in attesa, i duplicati certi senza contenuto).
export const DOC_TIMEOUT_MS = 10 * 60 * 1000;
export const WORKER_HEAP_MB = 2048;

// pa-1 (punto 3): un file che esaurisce l'heap del worker (oltre workerHeapMb) si rilegge una volta nel thread principale,
// come nella lettura in serie, se lì c'è più heap libero di quello che il worker aveva; altrimenti la rilettura
// rischierebbe di far cadere l'intero processo (heap esaurito nel thread principale: errore fatale, non intercettabile)
// e il file resta residuo con il motivo. stats: v8.getHeapStatistics() (passabile per i test)
export function oomRetryAllowed(heapMb, stats = getHeapStatistics()) {
  const free = stats.heap_size_limit - stats.used_heap_size;
  return { ok: free > heapMb * 1048576, freeMb: Math.round(free / 1048576) };
}

// harvestAsync: come harvest, con la lettura dei file in un pool di `jobs` worker. Il thread principale percorre la
// cartella, legge e calcola l'impronta (un file con l'impronta di un file precedente non sidecar è un duplicato certo: non
// va ai worker), poi accetta gli esiti NELL'ORDINE della cartella con lo stesso codice della lettura in serie: manifesto,
// parsed/, onFile, onParsed e quindi i codici DOC restano identici. Un worker che cade o va oltre docTimeoutMs su un
// file: quel file è residuo deferred con worker_error, il worker è sostituito e gli altri proseguono. Un worker che
// esaurisce la memoria (workerHeapMb) su un file: il file si rilegge una volta qui, in serie (oomRetryAllowed; voce del
// manifesto con worker_retry: "oom"), oppure, se il processo principale non ha più heap libero, è residuo come sopra.
// oomRetry = false: niente rilettura. _fault, _heapStats: solo per i test (guasti simulati nel worker, heap del processo).
export async function harvestAsync(input, { jobs = 2, docTimeoutMs = DOC_TIMEOUT_MS, workerHeapMb = WORKER_HEAP_MB, oomRetry = true, _fault = null, _probe = null, _heapStats = null, ...opts } = {}) {
  const h = harvestState(input, opts);
  const pool = createPool({ url: new URL("./harvest-worker.mjs", import.meta.url), size: jobs, heapMb: workerHeapMb, timeoutMs: docTimeoutMs,
    workerData: { redaction: h.cfg, secrets: h.cfg ? secretEnv(process.env) : {}, limits: h.limits, fault: _fault } });
  const pending = [];
  const firstHash = new Set();
  const window = Math.max(2, jobs * 2);
  let inflight = 0, walked = false, held = 0;
  // _probe (solo per i test): voci in attesa e byte di file letti trattenuti, al massimo
  const track = (item) => {
    pending.push(item);
    held += item.bytes ?? 0;
    if (_probe) { _probe.maxPending = Math.max(_probe.maxPending ?? 0, pending.length); _probe.maxHeldBytes = Math.max(_probe.maxHeldBytes ?? 0, held); }
  };
  const walker = walkFiles(input, (dir, e) => track({ kind: "dir", dir, e }));
  // tetto delle voci in attesa: duplicati certi, residui e cartelle illeggibili non vanno ai worker e non contano nella
  // finestra; senza tetto una cartella di molti duplicati sarebbe letta tutta in anticipo
  const pendingCap = window * 4;
  const fill = () => {
    while (!walked && inflight < window && pending.length < pendingCap) {
      const n = walker.next();
      if (n.done) { walked = true; break; }
      const p = h.prepare(n.value);
      if (p.done) { track({ kind: "skip", p }); continue; }
      const sure = p.buf.length > 0 && !SIDECAR_RE.test(p.rel) && firstHash.has(p.entry.sha256);
      if (!SIDECAR_RE.test(p.rel)) firstHash.add(p.entry.sha256);
      // duplicato certo: per l'accettazione bastano impronta e dimensione (entry), il contenuto non si trattiene
      if (sure) { p.buf = null; track({ kind: "file", p }); continue; }
      inflight++;
      const item = { kind: "file", p, bytes: p.buf.length };
      item.out = pool.run({ file: p.file, rel: p.rel, id: p.id, buf: p.buf }).then((res) => ({ res }), (err) => ({ err }));
      track(item);
    }
  };
  try {
    fill();
    while (pending.length) {
      const item = pending[0];
      const out = item.out ? await item.out : null;
      pending.shift();
      held -= item.bytes ?? 0;
      if (item.out) inflight--;
      if (item.kind === "dir") h.dirError(item.dir, item.e);
      else if (item.kind === "skip") h.skip(item.p.done, item.p.t0);
      else if (!out || out.res?.fallback) h.acceptSync(item.p);
      else if (out.err) {
        const e = out.err;
        const retry = e?.kind === "oom" && oomRetry ? oomRetryAllowed(workerHeapMb, _heapStats ?? undefined) : null;
        if (retry?.ok) {
          // memoria esaurita nel worker: una rilettura in serie qui, con l'esito della lettura in serie (documento o residuo)
          item.p.entry.worker_retry = "oom";
          h.acceptSync(item.p);
        } else {
          item.p.entry.worker_error = true;
          const notRetried = retry ? ` (non riletto in serie: ${retry.freeMb} MB di heap liberi nel processo principale, non più dei ${workerHeapMb} MB del worker)` : "";
          h.settle(item.p.entry, null, item.p.t0, { class: "deferred", reason: `lettura interrotta: ${e instanceof WorkerFailure ? e.message : `${e?.name ?? "Error"}: ${e?.message ?? e}`}${notRetried}; il file è stato saltato e gli altri proseguono: rilanciare l'ingestione su questo file${e?.kind === "timeout" ? " con un --doc-timeout maggiore" : e?.kind === "oom" ? " con --jobs 1 (o con più memoria per il processo: --max-old-space-size)" : ""}` });
        }
      } else acceptResult(h, item.p, out.res);
      fill();
    }
  } finally { await pool.close(); }
  return h.finish();
}

// esito di un worker accettato in ordine: il file, poi i figli di un .msg tenuto (un figlio il cui padre non è stato
// tenuto — duplicato, residuo — si scarta con il suo sottoalbero, come nella lettura in serie)
function acceptResult(h, p, res) {
  const { entry, t0 } = p;
  h.emit(h.settle(entry, res.top, t0), entry);
  const kept = new Set(entry.status === "parsed" && entry.format === "msg" ? [entry.path] : []);
  for (const { child: c, r, warnings } of res.children) {
    if (!kept.has(c.parent)) continue;
    const ce = childEntry(c);
    h.emit(h.settle(ce, r, Date.now() - c.ms, c.residue ?? null), ce);
    if (ce.status !== "parsed") continue;
    if (warnings.length) ce.warnings = [...(ce.warnings ?? []), ...warnings];
    if (ce.format === "msg") kept.add(ce.path);
  }
  if (res.error && kept.has(entry.path)) entry.warnings = [...(entry.warnings ?? []), res.error];
}


const HELP = `uso: node scripts/ingest/harvest.mjs --input <cartella> --root <workspace> [--scope XSC] [--customer ACME] [--dry-run] [--json] [--help]

Percorre la cartella, riconosce il formato di ogni file (estensione + byte iniziali) e produce il documento
normalizzato in <workspace>/_inbox/<scope>/parsed/<docId>.json con il manifesto _manifest.json.
Formati: docx xlsx pptx pdf xls(BIFF8) xsd wsdl openapi/json-schema export XML/JSON di configurazione JAGGAER
(workflow_definition, workflow_folders, document_config, form) csv/tsv txt/md html vtt/srt eml immagini
(con sidecar <img>.ocr.txt). Sconosciuti, archivi, Office 97-2003 non Excel, Snagit, file di sistema: residuo
con motivo (_inbox/<scope>/residue/_harvest.yaml). File identici: residuo duplicate.
--customer: livello C (customers/<C>/_inbox); senza: livello S (product/, _inbox/ nella radice).

Exit code: 0 ok · 1 errore utente (cartella assente, scope sconosciuto) · 2 errore di sistema · 3 uscita dentro il
repository del plugin (rifiutata: il workspace di conoscenza è separato).`;

function main(argv) {
  const { opts } = parseArgs(argv, { flags: ["dry-run"] });
  const asJson = !!opts.json;
  if (opts.help) { console.log(HELP); return 0; }
  if (!opts.input || (!opts.root && !opts["dry-run"])) return fail(asJson, 1, "richiesti --input <cartella> e --root <workspace>");
  try {
    const r = harvest(opts.input, { root: opts.root, scope: opts.scope ?? "XSC", customer: opts.customer ?? null, write: !opts["dry-run"] });
    console.log(JSON.stringify(asJson ? { ok: true, stats: r.stats, out: r.outDir, files: r.manifest } : { ok: true, ...r.stats, out: r.outDir }));
    return 0;
  } catch (e) {
    if (e instanceof PolicyError) return fail(asJson, 3, e.message);
    if (e instanceof UsageError || /cliente non valido/.test(e.message)) return fail(asJson, 1, e.message);
    return fail(asJson, 2, `errore di sistema: ${e.message ?? e}`);
  }
}

if (isMain(import.meta.url)) process.exit(main(process.argv.slice(2)));
