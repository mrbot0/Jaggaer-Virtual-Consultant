// scripts/kb/atlas-warm.mjs — riscaldamento in background delle cache dell'Atlas (punto 9 del piano velocità/stabilità,
// 10/12/2026). Lanciato staccato da SessionStart (hooks/scripts/session-context.mjs), mai atteso: verifica completa delle
// cartelle dei SEL dello scope (atlasIndex: cache «atlas-entry» con l'ora della verifica, che observe-append usa senza uno
// stat per file; buildIndex: cache «atlas-sel» di atlas-build e, dall'11/12/2026, «atlas-fld» e «atlas-flw» dei FLD e delle
// FLW dello scope). Così la prima lettura di pagina e il primo atlas-build della
// sessione trovano la cache pronta invece di pagare la lettura dei SEL (su AVVA ADM, 9860 file: decine di secondi a freddo).
//   node scripts/kb/atlas-warm.mjs --workspace <dir> --customer <C> --scope <S>
// Un solo riscaldamento per cliente e scope alla volta (lock in .jvc/cache, scaduto dopo 10 minuti). Esito ed eventuale
// errore in .jvc/cache/atlas-warm.jsonl; exit sempre 0 (chi lo lancia non aspetta e non deve mai fermarsi per questo).
import { openSync, closeSync, writeSync, statSync, unlinkSync, mkdirSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { atlasIndex } from "../chrome/atlas.mjs";
import { buildIndex } from "./atlas-build.mjs";
import { SCOPES } from "./codes.mjs";
import { parseArgs } from "../lib/args.mjs";
import { isMain } from "../lib/is-main.mjs";

export const WARM_LOCK_STALE_MS = 10 * 60 * 1000;
export const warmLockFile = (ws, customer, scope) => join(ws, ".jvc", "cache", `atlas-warm-${customer}-${scope}.lock`);

function takeLock(file, now) {
  try { return openSync(file, "wx"); } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    let age;
    try { age = now - statSync(file).mtimeMs; } catch { age = Infinity; }
    if (age < WARM_LOCK_STALE_MS) return null;   // un altro riscaldamento è in corso
    try { unlinkSync(file); } catch { /* tolto da un altro processo */ }
    try { return openSync(file, "wx"); } catch { return null; }
  }
}

// → { ok, skipped?, entries?, selectors?, ms?, error? }
export function atlasWarm({ ws, customer, scope }) {
  if (!ws || !/^[A-Z0-9]{4}$/.test(String(customer ?? "")) || !SCOPES.has(scope)) return { ok: false, skipped: "parametri non validi" };
  mkdirSync(join(ws, ".jvc", "cache"), { recursive: true });
  const lock = warmLockFile(ws, customer, scope);
  const fd = takeLock(lock, Date.now());
  if (fd === null) return { ok: true, skipped: "riscaldamento già in corso" };
  const t0 = Date.now();
  try {
    writeSync(fd, String(process.pid));
    const entries = atlasIndex(ws, customer, scope).length;
    const selectors = buildIndex(ws, customer, scope).selectors.length;
    return { ok: true, entries, selectors, ms: Date.now() - t0 };
  } finally {
    try { closeSync(fd); } catch { /* già chiuso */ }
    try { unlinkSync(lock); } catch { /* già tolto */ }
  }
}

function log(ws, rec) {
  try { mkdirSync(join(ws, ".jvc", "cache"), { recursive: true }); appendFileSync(join(ws, ".jvc", "cache", "atlas-warm.jsonl"), `${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...rec })}\n`); } catch { /* traccia non scrivibile */ }
}

export function main(argv) {
  const { opts } = parseArgs(argv);
  const ws = opts.workspace ? resolve(opts.workspace) : null;
  const where = { customer: opts.customer ?? null, scope: opts.scope ?? null };
  if (!ws) return 0;
  try { log(ws, { ...where, ...atlasWarm({ ws, customer: opts.customer, scope: opts.scope }) }); } catch (err) {
    // «quando va in errore non si deve bloccare subito ma deve fare quello che può e tracciare l'errore»
    log(ws, { ...where, ok: false, error: String(err?.message ?? err).slice(0, 300) });
  }
  return 0;
}

if (isMain(import.meta.url)) process.exit(main(process.argv.slice(2)));
