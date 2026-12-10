// post-dispatch (PostToolUse su ogni strumento, FAIL-OPEN) — 10/12/2026, punto 1 del piano velocità e stabilità: un solo
// processo node per chiamata invece di uno per hook (audit-append, browser-origin, observe-append, alm-record). La logica e
// la tabella sono in hooks/lib/post-dispatch.mjs; ogni parte fallita dà il suo avviso e le altre proseguono.
// Lo stdin si attende fino a 50 s (observe-append riceve snapshot di decine di MB; timeout del gruppo in hooks.json: 60 s).
// Prima di caricare qualunque modulo si attiva la cache di compilazione (hooks/lib/compile-cache.mjs, fail-open).
try { (await import("../lib/compile-cache.mjs")).enableHookCompileCache(); } catch { /* senza cache: identico, più lento */ }

const { runHook } = await import("../lib/io.mjs");

// Se il dispatcher stesso non si carica, su uno strumento del browser si azzera comunque l'URL corrente (come facevano
// browser-origin e observe-append: mai un'origine non confermata), poi l'avviso.
async function resetBrowserOrigin(input) {
  try {
    const { isBrowserTool } = await import("../lib/browser-tools.mjs");
    if (isBrowserTool(String(input?.tool_name ?? ""))) (await import("../lib/browser-origin.mjs")).resetOnFailure(input);
  } catch { /* i guard negano comunque su stato illeggibile */ }
}

runHook(async (input) => {
  let m;
  try { m = await import("../lib/post-dispatch.mjs"); } catch (err) { await resetBrowserOrigin(input); throw err; }
  return m.postDispatch(input);
}, { name: "post-dispatch", failClosed: false, stdinTimeoutMs: 50000 });
