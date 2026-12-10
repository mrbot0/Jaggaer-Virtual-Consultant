// alm-record (PostToolUse sugli strumenti MCP dell'ALM, fail-OPEN) — F0.2: registra in session.alm.created[] ciò che il
// plugin crea nell'ALM in questa sessione (guard-alm-write consente update e import solo su questi bersagli).
// Logica: hooks/lib/alm-record.mjs. 10/12/2026 (punto 1): in hooks.json lo esegue post-dispatch
// (hooks/lib/post-dispatch.mjs, stessa parte); lo script resta come punto d'ingresso equivalente.
import { runHook } from "../lib/io.mjs";
import { PARTS } from "../lib/post-dispatch.mjs";

runHook((input) => PARTS["alm-record"](input), { name: "alm-record", failClosed: false });
