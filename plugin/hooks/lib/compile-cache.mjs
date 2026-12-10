// Cache di compilazione di Node per i processi degli hook (10/12/2026, punto 1 del piano velocità e stabilità). Ogni
// chiamata di strumento avvia due processi node (pre-dispatch e post-dispatch) che compilano da capo decine di moduli
// del plugin; con module.enableCompileCache() il codice compilato si riusa fra un processo e l'altro.
// Dove: <workspace>/.jvc/cache/node-compile — solo in un workspace JVC che ha già la cartella .jvc (mai nella radice del
// plugin, coperta da integrity.json, né in progetti estranei). .jvc/** non è scrivibile dal modello (guard-scope e
// guard-config-scope negano Write/Edit/shell su .jvc/**), quindi la cache ha la stessa protezione dello stato di
// sessione. Node la invalida da sé quando cambia il sorgente (impronta del contenuto) o la versione di Node.
// Fail-open per costruzione: qualunque errore ⇒ nessuna cache, l'hook prosegue identico. JVC_NO_COMPILE_CACHE=1 la spegne.
// Solo moduli built-in: si carica prima di tutto il resto.
import { enableCompileCache } from "node:module";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export function compileCacheDir(env = process.env) {
  const root = env.JVC_WORKSPACE || env.CLAUDE_PROJECT_DIR;
  if (!root) return null;
  const jvc = join(resolve(root), ".jvc");
  return existsSync(jvc) ? join(jvc, "cache", "node-compile") : null;
}

export function enableHookCompileCache(env = process.env) {
  try {
    if (env.JVC_NO_COMPILE_CACHE === "1" || typeof enableCompileCache !== "function") return null;
    const dir = compileCacheDir(env);
    if (!dir) return null;
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
      // la cache non va mai nel repository della conoscenza
      writeFileSync(join(dir, "..", ".gitignore"), "*\n");
    }
    return enableCompileCache(dir);
  } catch { return null; }
}
