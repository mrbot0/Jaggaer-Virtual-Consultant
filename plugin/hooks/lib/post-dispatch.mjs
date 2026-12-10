// Dispatcher degli hook di PostToolUse (10/12/2026, punto 1 del piano velocità e stabilità). Prima hooks.json avviava fino
// a tre processi node per chiamata (audit-append su ogni strumento; browser-origin e observe-append sugli strumenti del
// browser; alm-record su quelli dell'ALM), ognuno con il suo avvio a freddo; ora hooks/scripts/post-dispatch.mjs li esegue
// in un solo processo, con la tabella hooks/lib/post-dispatch-table.json (stessi matcher e stesso ordine dei gruppi di
// prima). Semantica di ogni parte invariata (sono le stesse funzioni che eseguono gli script singoli):
//  - una parte alla volta, nell'ordine della tabella (audit-append, browser-origin, observe-append, alm-record): è uno degli
//    ordini possibili quando Claude Code li eseguiva in parallelo, ed è quello dei test end-to-end;
//  - isolamento: l'eccezione di una parte diventa il suo avviso (lo stesso testo che produceva runHook per lo script
//    singolo) e le parti successive girano comunque; browser-origin e observe-append azzerano l'URL corrente prima di
//    risalire, come prima;
//  - uscite unite: additionalContext e systemMessage delle parti, nell'ordine, separati da un a capo.
// observe-append conserva il suo tempo: il gruppo in hooks.json ha timeout 60 s e lo stdin si attende fino a 50 s; le parti
// prima di lei sono brevi (lock con attesa massima di 2–4 s).
import { readFileSync } from "node:fs";

const TABLE = JSON.parse(readFileSync(new URL("./post-dispatch-table.json", import.meta.url), "utf8")).PostToolUse;

async function resetOrigin(input, env) {
  try { (await import("./browser-origin.mjs")).resetOnFailure(input, env); } catch { /* i guard negano comunque su stato illeggibile */ }
}

// Le parti: la logica di ciascuno degli script di prima, con la stessa politica d'errore.
export const PARTS = Object.freeze({
  "audit-append": async (input, env = process.env) => (await import("./audit-append.mjs")).handle(input, env),
  "browser-origin": async (input, env = process.env) => {
    const m = await import("./browser-origin.mjs");
    try { return m.record(input, env); } catch (err) { m.resetOnFailure(input, env); throw err; }
  },
  // WP07 giro 1, I3: l'import sta dentro il try e il ripiego usa solo moduli leggeri
  "observe-append": async (input, env = process.env) => {
    let m;
    try { m = await import("./observe-append.mjs"); } catch (err) { await resetOrigin(input, env); throw err; }
    try { return await m.record(input, env); } catch (err) { m.resetOnFailure(input, env); throw err; }
  },
  "alm-record": async (input, env = process.env) => (await import("./alm-record.mjs")).record(input, env),
});

export function partsFor(tool) {
  const names = [];
  for (const g of TABLE) {
    if (!new RegExp(`^(?:${g.matcher ?? ".*"})$`).test(tool)) continue;
    for (const h of g.hooks) {
      const n = /scripts\/([a-z-]+)\.mjs/.exec(h.command)?.[1];
      if (!n) continue;
      if (!Object.hasOwn(PARTS, n)) throw new Error(`hook PostToolUse senza parte nel dispatcher: ${n}`);
      if (!names.includes(n)) names.push(n);
    }
  }
  return names;
}

// Avviso di una parte fallita: lo stesso testo di runHook (io.mjs) per uno script fail-open.
export function partWarning(name, err) {
  const msg = String(err?.message ?? err).slice(0, 300);
  return { stderr: `[jvc:${name}] avviso: ${msg}\n`, out: { systemMessage: `[jvc:${name}] avviso: hook non riuscito (${msg}); si prosegue.` } };
}

// Uscite delle parti → una sola uscita (null se nessuna parte ha detto qualcosa).
export function mergeOutputs(outs) {
  const ctx = [];
  const msgs = [];
  let hso = null;
  let top = {};
  for (const o of outs) {
    if (!o || typeof o !== "object") continue;
    const { systemMessage, hookSpecificOutput, ...rest } = o;
    if (typeof systemMessage === "string" && systemMessage) msgs.push(systemMessage);
    if (hookSpecificOutput && typeof hookSpecificOutput === "object") {
      const { additionalContext, ...other } = hookSpecificOutput;
      if (typeof additionalContext === "string" && additionalContext) ctx.push(additionalContext);
      hso = { ...other, ...(hso ?? {}) };
    }
    top = { ...rest, ...top };
  }
  if (!msgs.length && !ctx.length && !hso && !Object.keys(top).length) return null;
  const out = { ...top };
  if (hso || ctx.length) out.hookSpecificOutput = { hookEventName: "PostToolUse", ...(hso ?? {}), ...(ctx.length ? { additionalContext: ctx.join("\n") } : {}) };
  if (msgs.length) out.systemMessage = msgs.join("\n");
  return out;
}

export async function postDispatch(input, env = process.env, { parts = PARTS, stderr = (t) => process.stderr.write(t) } = {}) {
  const outs = [];
  for (const name of partsFor(String(input?.tool_name ?? ""))) {
    try { outs.push(await parts[name](input, env)); } catch (err) {
      const w = partWarning(name, err);
      try { stderr(w.stderr); } catch { /* stderr chiuso */ }
      outs.push(w.out);
    }
  }
  return mergeOutputs(outs);
}
