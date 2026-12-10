// pre-dispatch (PreToolUse su ogni strumento, FAIL-CLOSED) — 29/10/2026, punto 5 del piano: un solo processo node per
// chiamata. La logica è in hooks/lib/dispatch.mjs; qui runHook parte sempre (nessun controllo isMain: un guard che non
// parte è un guard spento).
// 10/12/2026 (punto 1 del piano velocità e stabilità): prima di caricare qualunque modulo si attiva la cache di
// compilazione di Node (hooks/lib/compile-cache.mjs, fail-open); per questo io.mjs si importa dinamicamente. Se io.mjs
// non si carica si nega comunque (prima, con l'import statico, il processo usciva con 1 e Claude Code lasciava passare).
try { (await import("../lib/compile-cache.mjs")).enableHookCompileCache(); } catch { /* senza cache: identico, più lento */ }

const failClosed = (err) => new Promise(() => {
  const reason = `guard error (fail-closed): pre-dispatch: io.mjs non caricabile: ${String(err?.message ?? err).slice(0, 240)}`;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }), () => process.exit(0));
});
const { runHook } = await import("../lib/io.mjs").catch(failClosed);

runHook(async (input) => (await import("../lib/dispatch.mjs")).dispatch(input), { name: "pre-dispatch", failClosed: true });
