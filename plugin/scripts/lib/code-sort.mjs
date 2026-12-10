// Ordinamento numerico dei codici (10/12/2026, piano velocità e stabilità, punto 5): il SEQ ha 4 cifre fino a 9999 e 5 da
// 10000, quindi l'ordine fra stringhe metterebbe C.X.ADM.SEL.10000 prima di C.X.ADM.SEL.2000. La chiave porta il SEQ (e la
// versione) a larghezza fissa: il confronto fra chiavi è l'ordine numerico. Vale per i codici item
// (<L>.<CLIENTE>.<SCOPE>.<TIPO>.<SEQ>[.v<N>]) e per i test (NRT.<CLIENTE>.<SCOPE>.<GENERE>.<SEQ>); ogni altro testo resta
// com'è. Modulo senza dipendenze: lo usa anche il DB (funzione SQL code_key di scripts/kb/sqlite.mjs) sul percorso degli hook.
const KEY_RE = /^((?:[A-Z]+\.)?[A-Z0-9]{3,4}\.[A-Z0-9]{3}\.[A-Z]{3}\.)(\d{4,5})(?:\.v(\d+))?$/;
export function codeSortKey(code) {
  const s = code === null || code === undefined ? "" : String(code);
  const m = KEY_RE.exec(s);
  return m ? `${m[1]}${m[2].padStart(5, "0")}.v${String(m[3] ?? 1).padStart(6, "0")}` : s;
}
export const compareCodes = (a, b) => { const x = codeSortKey(a); const y = codeSortKey(b); return x < y ? -1 : x > y ? 1 : 0; };
