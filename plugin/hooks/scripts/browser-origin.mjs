// browser-origin (PostToolUse sugli strumenti MCP del browser) — K5 giro 2 (N1).
// Registra session.browser.current_url solo dopo un navigate riuscito; azzera
// l'URL su cambi di scheda, errori e risposte non interpretabili. Non è un guard:
// su guasto consente con avviso (fail-open), ma prima azzera l'URL.
// Logica: hooks/lib/browser-origin.mjs. 10/12/2026 (punto 1): in hooks.json lo esegue post-dispatch
// (hooks/lib/post-dispatch.mjs, stessa parte); lo script resta come punto d'ingresso equivalente.
import { runHook } from "../lib/io.mjs";
import { PARTS } from "../lib/post-dispatch.mjs";

runHook((input) => PARTS["browser-origin"](input), { name: "browser-origin", failClosed: false });
