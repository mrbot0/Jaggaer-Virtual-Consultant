// Correzioni meccaniche dell'input al posto del diniego (10/12/2026, punto 2 del piano velocità e stabilità). Nei replay
// delle sessioni reali di AVVA ed ENEL 1180 dinieghi su 1604 in esplorazione erano take_snapshot o screenshot con il file
// di uscita fuori dalla cartella della sessione: l'agente riprovava, a volte per decine di chiamate.
// Documentazione degli hook di Claude Code (https://code.claude.com/docs/en/hooks, «PreToolUse decision control»):
// hookSpecificOutput.updatedInput SOSTITUISCE l'intero input dello strumento; con permissionDecision "allow" approva da sé
// (salterebbe il permesso dell'utente), con "ask" mostra l'input corretto all'utente, senza permissionDecision la chiamata
// corretta segue il flusso normale dei permessi. Quindi il dispatcher (hooks/lib/dispatch.mjs):
//  1. calcola qui la correzione SENZA effetti (puro calcolo sul percorso);
//  2. valuta TUTTI i guard sull'input corretto: se uno nega vince il suo diniego, se uno chiede conferma si chiede;
//  3. solo allora restituisce updatedInput, mai con "allow" (la correzione non allenta nessuna decisione: la chiamata
//     corretta è una che i guard consentono così com'è) e con una nota per l'agente (additionalContext).
// Correzione applicata (sicura per costruzione):
//  - Chrome DevTools take_snapshot / take_screenshot con filePath fuori dalle cartelle di lavoro della sessione
//    (customers/<C>/.sessions/<sid>/, evidence/, runs/) ⇒ stesso nome in customers/<C>/.sessions/<sid>/snapshots/
//    (take_snapshot con estensione .txt, quella che il server impone e che observe-append legge). chrome-devtools-mcp
//    accetta percorsi assoluti dentro le radici del workspace e crea la cartella (verificato sul codice di
//    chrome-devtools-mcp 1.9.0, la versione fissata in .mcp.json).
// Non corretti (il guard nega come prima): file di stato dentro le cartelle di lavoro (session.json, approvals.jsonl,
// lock…: decisione di sicurezza), caratteri di controllo, percorsi non risolvibili, browser_batch, chiavi non classificate,
// Playwright (il server salva i nomi relativi sotto la sua cartella di output e, nella 0.0.41 del plugin, rifiuta i
// percorsi assoluti fuori da essa: il motivo del diniego contiene la chiamata corretta esatta, guards/browser.mjs).
import { join } from "node:path";

const FIXABLE = new Set(["take_snapshot", "take_screenshot"]);
const CONTROL = /[\x00-\x1f\x7f\x85\u2028\u2029]/;

// Prefiltro senza import: solo questi strumenti possono avere una correzione (il dispatcher non carica nulla per gli altri).
export const mayCorrect = (input) => typeof input?.tool_input?.filePath === "string" && /take_s(?:napshot|creenshot)$/.test(String(input?.tool_name ?? ""));

// → { input, field, from, to, note, ctx } | null. Nessun effetto collaterale; ogni dubbio ⇒ null (decidono i guard).
export async function correctionFor(input, env = process.env) {
  if (!mayCorrect(input)) return null;
  const tool = String(input.tool_name);
  const ti = input.tool_input;
  if (typeof ti !== "object" || Array.isArray(ti) || !ti.filePath.trim() || CONTROL.test(ti.filePath)) return null;
  const { isBrowserTool, classify } = await import("./browser-tools.mjs");
  if (!isBrowserTool(tool)) return null;
  const call = classify(tool, ti);
  if (call.family !== "chrome-devtools" || !FIXABLE.has(call.op) || call.actions || call.kind !== "read" || call.unknownKeys?.length) return null;
  const { guardContext } = await import("./guards/common.mjs");
  let ctx;
  try { ctx = guardContext(input, env); } catch { return null; }
  if (!ctx.jvc || !ctx.customer || !ctx.sid || !ctx.session) return null;
  const { outputPlace, fixedName, CORRECTED_FROM } = await import("./guards/browser.mjs");
  if (outputPlace(ctx, ti.filePath) !== "outside") return null;
  const dir = join(ctx.ws, "customers", ctx.customer, ".sessions", ctx.sid, "snapshots");
  const to = join(dir, fixedName(ti.filePath, call.op));
  if (outputPlace(ctx, to) !== "ok") return null;
  const note = `[pre-dispatch] percorso corretto: il file di ${call.op} era fuori dalla cartella della sessione (${ti.filePath}); `
    + `il server lo scrive in ${to}. Nelle prossime chiamate usa direttamente un percorso in ${dir}.`;
  const fixed = { ...input, tool_input: { ...ti, filePath: to } };
  fixed[CORRECTED_FROM] = { field: "filePath", from: ti.filePath };
  return { input: fixed, field: "filePath", from: ti.filePath, to, note, ctx };
}
