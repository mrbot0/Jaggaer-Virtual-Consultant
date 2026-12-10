// PostToolUse `.*` (fail-OPEN): un evento §46.7 per ogni chiamata di strumento, con hash concatenato.
// 10/12/2026 (punto 1): in hooks.json non è più registrato da solo — lo esegue post-dispatch insieme agli altri hook
// PostToolUse (hooks/lib/post-dispatch.mjs). La logica è in hooks/lib/audit-append.mjs; lo script resta come punto
// d'ingresso equivalente (test, diagnosi) con la stessa politica d'errore.
import { runHook } from "../lib/io.mjs";
import { PARTS } from "../lib/post-dispatch.mjs";
import { isMain } from "../../scripts/lib/is-main.mjs";

export { verifyChain } from "../lib/audit.mjs";
export { summarizeInput } from "../lib/tool-summary.mjs";
export { handle } from "../lib/audit-append.mjs";

if (isMain(import.meta.url)) runHook((input) => PARTS["audit-append"](input), { name: "audit-append", failClosed: false });
