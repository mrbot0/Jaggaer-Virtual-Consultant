import { readFileSync } from "node:fs";
export const REGISTRY = JSON.parse(readFileSync(new URL("../../schemas/registry.json", import.meta.url), "utf8"));
export const SCOPES = new Set(REGISTRY.scopes);
// SEQ (10/12/2026, piano velocità e stabilità, punto 5): 4 cifre con zeri iniziali fino a 9999 (i codici esistenti non
// cambiano), poi 5 cifre senza zeri iniziali (10000–99999). Una sola forma per numero: 01234 non è un alias di 1234.
// Stessa grammatica nei pattern degli schemi (schemas/*.json) e nelle regex dei codici degli script e dei guard.
export const SEQ_RE_SOURCE = "(?:\\d{4}|[1-9]\\d{4})";
const RE = new RegExp(`^([SCL])\\.([A-Z0-9]{3,4})\\.([A-Z0-9]{3})\\.([A-Z]{3})\\.(${SEQ_RE_SOURCE})(?:\\.v(\\d+))?$`);

export function parseCode(code) {
  const m = RE.exec(code);
  if (!m) return null;
  const [, level, customer, scope, type, seq, ver] = m;
  return { level, customer, scope, type, seq: Number(seq), version: ver ? Number(ver) : 1 };
}

export function isValidCode(code) {
  const p = parseCode(code);
  if (!p) return false;
  if (p.level === "S" && p.customer !== "STD") return false;
  if (p.level !== "S" && (p.customer === "STD" || p.customer.length !== 4)) return false;
  if (!SCOPES.has(p.scope)) return false;
  const levels = REGISTRY.types[p.type];
  return Array.isArray(levels) && levels.includes(p.level);
}

// Ordine numerico dei codici (9999 prima di 10000): scripts/lib/code-sort.mjs, anche funzione SQL code_key del DB.
export { codeSortKey, compareCodes } from "../lib/code-sort.mjs";
