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
// Correzione applicata (sicura per costruzione): un parametro di output di Chrome DevTools fuori dalle cartelle di lavoro
// della sessione (customers/<C>/.sessions/<sid>/, evidence/, runs/) ⇒ stesso nome breve in customers/<C>/.sessions/<sid>/snapshots/,
// con l'estensione che il server imporrebbe (guards/browser.mjs, fixedTarget). chrome-devtools-mcp accetta percorsi assoluti
// dentro le radici del workspace e crea la cartella per i file salvati con saveFile (verificato sul codice di chrome-devtools-mcp
// 1.9.0, la versione fissata in .mcp.json); heap snapshot e screencast no, quindi il dispatcher crea snapshots/ se la correzione passa.
// 11/12/2026 (punti aperti dei rami perf-1 e perf-3, punto 1): oltre a take_snapshot e take_screenshot anche heap snapshot,
// trace di performance, corpi delle richieste di rete, report Lighthouse e screencast — parametri reali verificati sullo schema
// esposto dal server del plugin e sul codice della 1.9.0 (screencast_start solo con --experimental-screencast, esposto da altri
// server chrome-devtools; non classificato: lo consente solo il profilo esplorazione, fuori il guard lo nega e la correzione non si
// applica). Una chiamata con chiavi fuori dallo schema reale non si corregge.
// Non corretti (il guard nega come prima): file di stato dentro le cartelle di lavoro (session.json, approvals.jsonl,
// lock…: decisione di sicurezza), un file che il server scriverebbe su un file di stato cambiando l'estensione, caratteri di
// controllo, percorsi non risolvibili, browser_batch, chiavi non classificate, Playwright (la 0.0.41 del plugin salva ogni file,
// anche i nomi relativi, sotto <radice MCP>/.playwright-mcp e rifiuta i percorsi fuori da essa: nessun input Playwright scrive
// nella sessione; il motivo del diniego dice di omettere filename o di usare Chrome DevTools, guards/browser.mjs).
import { join } from "node:path";

// operazione di Chrome DevTools → parametri di output correggibili (schema reale dei server dichiarati dal plugin)
export const FIXABLE = Object.freeze({
  take_snapshot: ["filePath"], take_screenshot: ["filePath"], take_heapsnapshot: ["filePath"],
  performance_start_trace: ["filePath"], performance_stop_trace: ["filePath"],
  get_network_request: ["requestFilePath", "responseFilePath"], lighthouse_audit: ["outputDirPath"], screencast_start: ["filePath"],
});
// operazioni assenti dalla tabella di classify (restano "other"): chiavi dello schema reale (chrome-devtools-mcp 1.9.0, screencast.js)
const UNCLASSIFIED_SCHEMA = Object.freeze({ screencast_start: ["pageId", "filePath"] });
const CONTROL = /[\x00-\x1f\x7f\x85\u2028\u2029]/;
const OP_RE = new RegExp(`__(${Object.keys(FIXABLE).join("|")})$`);

// Prefiltro senza import: solo questi strumenti possono avere una correzione (il dispatcher non carica nulla per gli altri).
export const mayCorrect = (input) => {
  const op = OP_RE.exec(String(input?.tool_name ?? ""))?.[1];
  const ti = input?.tool_input;
  return !!op && !!ti && typeof ti === "object" && !Array.isArray(ti) && FIXABLE[op].some((k) => typeof ti[k] === "string");
};

// → { input, fields: [{ field, from, to }], field, from, to, dirs, note, ctx } | null. Nessun effetto collaterale; ogni dubbio
// ⇒ null (decidono i guard sull'input originale, come prima).
export async function correctionFor(input, env = process.env) {
  if (!mayCorrect(input)) return null;
  const tool = String(input.tool_name);
  const ti = input.tool_input;
  const { isBrowserTool, classify } = await import("./browser-tools.mjs");
  if (!isBrowserTool(tool)) return null;
  const call = classify(tool, ti);
  if (call.family !== "chrome-devtools" || call.actions || !Object.hasOwn(FIXABLE, call.op) || call.unknownKeys?.length) return null;
  if (Object.hasOwn(UNCLASSIFIED_SCHEMA, call.op)) {
    if (Object.keys(ti).some((k) => !UNCLASSIFIED_SCHEMA[call.op].includes(k)) || (Object.hasOwn(ti, "pageId") && !Number.isInteger(ti.pageId))) return null;
  } else if (call.kind === "other") return null;
  const { guardContext } = await import("./guards/common.mjs");
  let ctx;
  try { ctx = guardContext(input, env); } catch { return null; }
  if (!ctx.jvc || !ctx.customer || !ctx.sid || !ctx.session) return null;
  const { outputPlace, fixedTarget, sessionSnapshotsDir, CORRECTED_FROM } = await import("./guards/browser.mjs");
  const fields = [];
  for (const field of FIXABLE[call.op]) {
    const raw = ti[field];
    if (raw === undefined) continue;
    if (typeof raw !== "string" || !raw.trim() || CONTROL.test(raw)) return null;
    const place = outputPlace(ctx, raw);
    if (place === "ok") continue;
    if (place !== "outside") return null;                       // file di stato, non risolvibile: decide il guard
    const to = fixedTarget(ctx, call.op, field, raw, ti);
    if (!to || outputPlace(ctx, to) !== "ok") return null;
    fields.push({ field, from: raw, to });
  }
  if (!fields.length) return null;
  const dir = sessionSnapshotsDir(ctx);
  const what = (f) => `il file di ${call.op}${FIXABLE[call.op].length > 1 ? ` (${f.field})` : ""} era fuori dalla cartella della sessione (${f.from}); il server lo scrive in ${f.to}`;
  // 11/12/2026 (punti aperti, punto 7): in modalità auto Claude Code fa rivedere al classificatore l'input scritto da Claude,
  // non quello corretto, e può negare la chiamata cambiata («a hook changed this call's input after auto mode reviewed it»;
  // esenti solo Bash, PowerShell, Monitor, Edit, Write, NotebookEdit — code.claude.com/docs/en/hooks, «PreToolUse
  // updatedInput in auto mode»). Rifatta identica, la rivede il classificatore e il pre-dispatch non la cambia più.
  const note = `[pre-dispatch] percorso corretto: ${fields.map(what).join("; ")}. Nelle prossime chiamate usa direttamente un percorso in ${dir}. Se in modalità auto Claude Code nega questa chiamata perché un hook ne ha cambiato l'input, rifalla identica con il percorso corretto.`;
  const fixed = { ...input, tool_input: { ...ti, ...Object.fromEntries(fields.map((f) => [f.field, f.to])) } };
  const fp = fields.find((f) => f.field === "filePath");
  fixed[CORRECTED_FROM] = { ...(fp ? { field: "filePath", from: fp.from } : {}), fields: fields.map(({ field, from }) => ({ field, from })) };
  const dirs = [...new Set(fields.map((f) => (f.field === "outputDirPath" ? f.to : join(f.to, ".."))))];
  return { input: fixed, fields, field: fields[0].field, from: fields[0].from, to: fields[0].to, dirs, note, ctx };
}
