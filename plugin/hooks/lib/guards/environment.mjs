// guard-environment (PreToolUse su mcp__.*, FAIL-CLOSED) — §51.2, §44.4.
//  - nessun ambiente dichiarato ⇒ deny di ogni strumento del browser;
//  - environments.yaml cambiato o sparito dopo `use env` ⇒ deny;
//  - navigate: l'host deve essere in allowed_hosts dell'ambiente DICHIARATO
//    (userinfo, suffissi, prefissi, IP, schemi non http(s), porte non dichiarate,
//    redirect SSO verso host non in lista ⇒ deny "host non dichiarato"), salvo dove la policy concede
//    navigazione_libera (esplorazione: ogni URL) o host_non_dichiarati (standard e piano in sandbox e
//    pre-produzione verificate, 11/12/2026: solo per host assenti da allowed_hosts; restano negati schemi,
//    userinfo, IP letterali, nomi di rete locale, porte non predefinite, host nello stesso dominio
//    registrabile dell'ambiente e host riservati — altri ambienti del cliente, come la produzione, con
//    l'istantanea di /use env, e altri clienti del workspace; istantanea assente, voce di produzione
//    cambiata o file illeggibile ⇒ eccezione sospesa);
//  - dichiarato ma non verificato (env-check) ⇒ solo navigate e letture;
//  - script nella pagina (evaluate_script, javascript_tool, browser_evaluate,
//    initScript, run_code) ⇒ deny fuori dall'esplorazione (piano attivo, altre modalità, produzione); `other` ⇒ deny;
//  - file scritti dal server del browser solo nelle cartelle di lavoro;
//  - browser_batch: ogni azione valutata in sequenza, basta un deny.
// Giro di correzione 1 — origine verificata a ogni azione (C3, Minor 3):
//  - ogni navigate consentito registra session.browser.current_url (e la scheda,
//    se la chiamata la nomina); back/forward rendono l'URL ignoto, reload lo tiene;
//  - cambi di scheda/pagina/browser (tabs_select, tabs_create, select_page,
//    new_page, switch_browser, browser_tabs select|new|close, close…) lo azzerano;
//  - azioni con effetto (input, click, upload, dialog, emulazione) e storia
//    (back/forward/reload) richiedono un URL corrente NOTO su un host dichiarato
//    e la stessa scheda della navigazione registrata; ignoto ⇒ deny "naviga prima";
//  - URL corrente noto ma fuori lista ⇒ deny di ogni azione che non sia navigate (stessa eccezione di navigate).
// Server MCP non da browser (I5): con un ambiente dichiarato, ogni mcp__* il cui
// server non è in hooks/lib/mcp-allowlist.json (file del plugin) ⇒ deny.
// Consentito = nessun output (un allow esplicito scavalcherebbe i permessi).
import { readFileSync, statSync, mkdirSync } from "node:fs";
import { isAbsolute, resolve as resolvePath, join as joinPath } from "node:path";
import { callKey } from "../ref-history.mjs";
import { guardContext, denyAudited } from "./common.mjs";
import { browserGuarded, declaredEnvFresh, urlRefusal, undeclaredContext, outputRefusal, writesRefusal, navigateCall, CORRECTED_FROM, SCRIPT_DENIED, claudeEffectRefusal } from "./browser.mjs";
import { isBrowserTool, mcpServer } from "../browser-tools.mjs";
import { updateSessionFile } from "../session-state.mjs";
import { allows } from "../policy.mjs";

const G = "guard-environment";
const ALLOW_FILE = JSON.parse(readFileSync(new URL("../mcp-allowlist.json", import.meta.url), "utf8"));
const ALLOW = new Set(ALLOW_FILE.servers);
// 19/11/2026 (revisione di sicurezza): strumenti singoli ammessi (nome esatto mcp__<server>__<strumento>) per i server di cui
// solo alcuni strumenti sono innocui (ccd_session: capitoli sì, attività che avviano altre sessioni no)
const ALLOW_TOOLS = new Set(ALLOW_FILE.tools ?? []);
// 10/12/2026 (punto 3 del piano velocità e stabilità; replay: 2131 dinieghi «URL ignoto» a cascata, l'agente riprovava il click):
// il motivo dice la chiamata di navigazione esatta della stessa famiglia (hooks/lib/guards/browser.mjs, navigateCall).
const NAVIGATE_FIRST = "URL della pagina corrente ignoto (nessuna navigazione registrata, o scheda/pagina cambiata)";
const navigateFirst = (ctx, env, a) => {
  const call = navigateCall(ctx, a, env);
  return call ? `${NAVIGATE_FIRST}: naviga prima con ${call} (o verso un'altra pagina di un host dichiarato), poi ripeti l'azione`
    : `${NAVIGATE_FIRST}: esegui prima navigate verso un host dichiarato dell'ambiente`;
};
// Comando esatto della verifica dell'impronta (come commands/use.md), con il percorso del plugin e la sessione.
const envCheckCommand = (ctx, env) => `node "${String(ctx.plugin).replace(/\\/g, "/")}/scripts/chrome/env-check.mjs" --env ${env.id} --snapshot <file> --write-session --session ${ctx.sid} --json`;

function hrefOf(url) { try { return new URL(url.trim()).href; } catch { return null; } }

// Valuta un'azione sullo stato del browser `st` ({ url, tab }), che aggiorna. → motivo | null
function check(ctx, env, a, st) {
  // Policy unica (hooks/lib/policy.mjs, profili in policy-profiles.json): nel profilo esplorazione (sandbox o pre-produzione,
  // nessun piano attivo) le capacità sotto sono concesse; produzione, piano e standard come prima. Restano sempre: i file
  // scritti dal server solo nelle cartelle di lavoro; cancellazioni e upload li decide guard-config-scope.
  // 11/12/2026 (punti aperti, punto 8, decisione dell'utente): host_non_dichiarati è concessa anche nei profili standard e
  // piano con un ambiente sandbox o preprod VERIFICATO (policy-profiles.json): niente diniego «host non dichiarato» né «pagina
  // corrente fuori dall'ambiente» per il solo host (schemi, credenziali nell'URL, IP letterali e host degli altri ambienti del
  // cliente restano negati); in produzione e con un ambiente non verificato o di altro tipo resta com'era.
  const can = (cap) => allows(ctx.session, cap, env.type, { verified: env.verified === true });
  if (a.kind === "other" && !can("strumenti_non_classificati")) return `strumento o parametri del browser non classificati (${a.tool ?? ctx.tool}${a.action ? ` action=${a.action}` : ""}${a.unknownKeys ? ` chiavi: ${a.unknownKeys.join(", ")}` : ""}): negato per default`;
  if (a.kind === "script" && !can("script_nella_pagina")) return SCRIPT_DENIED;
  // 11/12/2026 (punti aperti, punto 1): anche il file che il server scrive davvero (estensione imposta da chrome-devtools-mcp)
  const out = outputRefusal(ctx, a.outputs, a) ?? writesRefusal(ctx, a);
  if (out) return out;
  const tab = a.tab ?? null;
  const freeNav = can("navigazione_libera");
  // host riservati (altri ambienti del cliente, altri clienti, istantanea di /use env): letti solo se l'host non è in lista,
  // una volta per chiamata (undeclaredContext in browser.mjs)
  let reserved;
  const undeclaredOk = can("host_non_dichiarati") ? () => (reserved === undefined ? (reserved = undeclaredContext(ctx, env)) : reserved) : null;
  if (a.kind === "navigate" && !a.history) {
    const r = freeNav ? null : urlRefusal(a.url, env, { customer: ctx.customer, undeclaredOk });
    if (r) return r;
    if (a.switches) { st.url = null; st.tab = null; } else { st.url = hrefOf(a.url); st.tab = tab; }
    st.changed = true;
    return null;
  }
  // l'URL corrente, se noto, deve essere di un host dichiarato
  if (st.url && !freeNav) {
    const r = urlRefusal(st.url, env, { remedy: false, undeclaredOk });
    if (r) return `pagina corrente fuori dall'ambiente dichiarato (${r}): torna su un host dichiarato con ${navigateCall(ctx, a, env) ?? "navigate"}`;
  }
  if (a.kind === "read") {
    if (a.switches) { st.url = null; st.tab = null; st.changed = true; }
    return null;
  }
  // storia della scheda e azioni con effetto
  if (!env.verified && !can("ambiente_non_verificato")) return `ambiente ${env.id} dichiarato ma non verificato: esegui env-check (impronta a ≥ 2 segnali) prima di azioni diverse da navigazione verso un URL e lettura (§51.2) — salva uno snapshot completo della pagina in un file della cartella snapshots/ della sessione, poi ${envCheckCommand(ctx, env)}`;
  if (!st.url && !can("url_ignoto")) return navigateFirst(ctx, env, a);
  if (a.kind === "navigate" && a.history && a.historyKind !== "reload") { st.url = null; st.changed = true; }
  if (tab !== (st.tab ?? null) && !can("scheda_diversa")) {
    const call = navigateCall(ctx, a, env);
    return `scheda diversa da quella della navigazione registrata (${tab ?? "scheda attiva"} ≠ ${st.tab ?? "scheda attiva"}): naviga prima in questa scheda${call ? ` con ${call}` : ""}`;
  }
  return null;
}

const browser = browserGuarded(G, async (ctx, no) => {
  const { env, reason } = await declaredEnvFresh(ctx);
  if (!env) return no(reason);
  // WP08 (decisione del controllore su WP07): effetti del browser di Claude solo in sandbox
  const ce = claudeEffectRefusal(ctx, env.type);
  if (ce) return no(ce);
  const b = ctx.session.browser ?? {};
  const st = { url: typeof b.current_url === "string" && b.current_url ? b.current_url : null, tab: b.tab ?? null, changed: false };
  for (const a of ctx.actions) {
    const r = check(ctx, env, a, st);
    if (r) return no(r);
  }
  // Giro 2 (N1): PreToolUse non registra MAI un URL (la chiamata può ancora essere
  // negata da un altro guard, dal permesso o fallire). Può solo AZZERARLO quando la
  // chiamata naviga o cambia scheda: l'URL tornerà noto solo se browser-origin
  // (PostToolUse) vede il navigate riuscito.
  const cur = ctx.session.browser ?? {};
  if (st.changed && (cur.current_url != null || cur.tab != null)) updateSessionFile(ctx.sessionFile, (s) => { s.browser = { ...(s.browser ?? {}), current_url: null, tab: null, updated_by: G }; });
  snapshotFileMarker(ctx);
  return null;
});

// Sicurezza 1 (27/10/2026): take_snapshot di DevTools con filePath assoluto — marcatore della chiamata (tool_use_id) con il
// percorso, l'ora e l'mtime precedente del file: observe-append legge il file solo se lo strumento l'ha scritto DOPO questo
// momento (un file scritto prima, o senza marcatore, non vale). Crea la cartella snapshots/ della sessione. Un guasto qui
// non nega la chiamata: senza marcatore il file semplicemente non si legge (fail-closed per il legame).
const SNAPSHOT_CALLS_MAX = 16;
function snapshotFileMarker(ctx) {
  try {
    const a = ctx.actions.length === 1 ? ctx.actions[0] : null;
    if (!a || (a.family ?? ctx.call?.family) !== "chrome-devtools" || a.op !== "take_snapshot" || !Array.isArray(a.outputs) || a.outputs.length !== 1) return;
    const raw = a.outputs[0];
    if (typeof raw !== "string" || !isAbsolute(raw)) return;
    const path = resolvePath(raw);
    let before = null;
    try { before = statSync(path).mtimeMs; } catch { before = null; }
    try { mkdirSync(joinPath(ctx.ws, "customers", ctx.customer, ".sessions", ctx.sid, "snapshots"), { recursive: true }); } catch { /* lo crea lo strumento */ }
    const key = callKey(ctx.input);
    // 10/12/2026 (punto 2): percorso riscritto dal pre-dispatch ⇒ anche quello chiesto dal modello (vedi observe/snapshot-file.mjs)
    const from = ctx.input?.[CORRECTED_FROM]?.field === "filePath" && typeof ctx.input[CORRECTED_FROM].from === "string" ? ctx.input[CORRECTED_FROM].from : null;
    updateSessionFile(ctx.sessionFile, (s) => {
      const calls = { ...(s.browser?.snapshot_calls ?? {}), [key]: { path, ts: Date.now(), before, ...(from ? { from } : {}) } };
      s.browser = { ...(s.browser ?? {}), snapshot_calls: Object.fromEntries(Object.entries(calls).slice(-SNAPSHOT_CALLS_MAX)) };
    });
  } catch { /* nessun marcatore */ }
}

function mcpOther(input, env) {
  const ctx = guardContext(input, env);
  if (!ctx.jvc || !ctx.session?.env) return null;
  const server = mcpServer(ctx.tool);
  if ((server && ALLOW.has(server)) || ALLOW_TOOLS.has(ctx.tool)) return null;
  return denyAudited(ctx, G, `server MCP ${server ?? ctx.tool} non ammesso con un ambiente dichiarato: non è una famiglia del browser classificata né è in hooks/lib/mcp-allowlist.json del plugin (uno strumento non classificato può agire sul tenant): non riprovarlo, usa i server del browser del plugin (chrome-devtools, playwright) o fai a meno di questo strumento`);
}

export function decide(input, env = process.env) {
  const tool = String(input.tool_name ?? "");
  if (isBrowserTool(tool)) return browser(input, env);
  if (tool.startsWith("mcp__")) return mcpOther(input, env);
  return null;
}
