// observe-append (PostToolUse sugli strumenti MCP del browser) — K6.2, §20.1, §20.6, §29.6.
// Un'OBS per ogni risultato del browser, ERR grezzi, redazione alla cattura, origine osservata.
// Fail-OPEN con avviso (mai un blocco), ma un guasto azzera l'URL corrente — anche se il modulo non si carica
// (WP07 giro 1, I3: l'import sta dentro il try e il ripiego usa solo moduli leggeri).
// Logica: hooks/lib/observe-append.mjs. 10/12/2026 (punto 1): in hooks.json lo esegue post-dispatch
// (hooks/lib/post-dispatch.mjs, stessa parte); lo script resta come punto d'ingresso equivalente.
import { runHook } from "../lib/io.mjs";
import { PARTS } from "../lib/post-dispatch.mjs";

runHook((input) => PARTS["observe-append"](input), { name: "observe-append", failClosed: false, stdinTimeoutMs: 50000 });
