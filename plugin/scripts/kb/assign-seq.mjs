import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { SEQ_RE_SOURCE } from "./codes.mjs";

// SEQ a 4 cifre con zeri iniziali fino a 9999, poi 5 cifre (10000–99999, punto 5 del piano): padStart(4) dà entrambe.
export function formatCode({ level, customer, scope, type, seq, version = 1 }) {
  return `${level}.${customer}.${scope}.${type}.${String(seq).padStart(4, "0")}${version > 1 ? `.v${version}` : ""}`;
}
// Tabelle i cui codici seguono il formato item (§5): `items` per la
// conoscenza, `decisions` per i DEC scritti da dt-eval (§29.6). Allow-list:
// il nome della tabella non arriva mai in SQL da input esterno. K6.2: `observations` per le OBS di observe-append.
// WP09a: `doc_profiles` per i DOC profilati prima della promozione (profile-doc prende il massimo con `items`).
// WP09d: `analysis_items` per PAT, PBK, BRF, RUL del dominio analitico (fuori dall'indice di kb).
const SEQ_TABLES = new Set(["items", "decisions", "observations", "doc_profiles", "analysis_items"]);
export function assignSeq(db, { level, customer, scope, type }, { table = "items" } = {}) {
  if (!SEQ_TABLES.has(table)) throw new Error(`tabella non ammessa per assign-seq: ${table}`);
  return db.transaction(() => {
    const prefix = `${level}.${customer}.${scope}.${type}.`;
    // 10/12/2026 (punto 5 del piano): il SEQ intero dopo il prefisso (4 o 5 cifre; CAST si ferma al «.v<N>» della
    // versione). Prima substr(…, 4): dopo C.X.ADM.SEL.10000 il massimo letto restava 9999 (i primi 4 caratteri di 10000
    // sono 1000) e il prossimo codice tornava 10000, già usato.
    const row = db.prepare(`select max(cast(substr(code, length(?)+1) as integer)) as m from ${table} where code like ? || '%'`).get(prefix, prefix);
    return (row?.m ?? 0) + 1;
  })();
}

// 18/11/2026 (ciclo di bug fixing): `kb next-code`. Lo scope-digester deve dare un codice a ogni bozza («il SEQ lo assegna
// il DB, mai inventato») ma nessun comando glielo dava (MANUAL citava un assign-seq di kb.mjs che non esisteva): i codici
// si inventavano, con il rischio di collidere con un item di kb/ o con un'altra bozza. I prossimi `count` codici liberi:
// oltre il massimo SEQ di items (e di doc_profiles per i DOC), dei file di kb/ non ancora indicizzati (kbDir) e delle
// bozze in <inbox>/<S>/digested/. Non prenota nulla: il codice è occupato quando la bozza è scritta (subito dopo).
const FILE_SEQ = new RegExp(`^(${SEQ_RE_SOURCE})(?:\\.v\\d+)?\\.ya?ml$`);
const CODE_SEQ = new RegExp(`\\.${SEQ_RE_SOURCE}$`);
const fileSeqs = (dir, prefix) => {
  if (!dir || !existsSync(dir)) return [];
  const out = [];
  for (const f of readdirSync(dir)) if (f.startsWith(prefix)) { const m = FILE_SEQ.exec(f.slice(prefix.length)); if (m) out.push(Number(m[1])); }
  return out;
};
export function nextCodes(db, { level, customer, scope, type }, { inbox = null, kbDir = null, count = 1 } = {}) {
  const key = { level, customer, scope, type };
  const prefix = `${level}.${customer}.${scope}.${type}.`;
  const seqs = [assignSeq(db, key) - 1];
  if (type === "DOC") seqs.push(assignSeq(db, key, { table: "doc_profiles" }) - 1);
  if (inbox) seqs.push(...fileSeqs(join(inbox, scope, "digested"), prefix));
  if (kbDir) seqs.push(...fileSeqs(kbDir, prefix));
  const start = Math.max(0, ...seqs) + 1;
  const n = Math.max(1, Math.min(50, Math.trunc(Number(count) || 1)));
  return Array.from({ length: n }, (_, i) => formatCode({ ...key, seq: start + i })).filter((c) => CODE_SEQ.test(c));
}
