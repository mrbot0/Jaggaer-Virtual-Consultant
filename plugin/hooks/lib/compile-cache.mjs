// Cache di compilazione di Node per i processi degli hook (10/12/2026, punto 1 del piano velocità e stabilità). Ogni
// chiamata di strumento avvia due processi node (pre-dispatch e post-dispatch) che compilano da capo decine di moduli
// del plugin; con module.enableCompileCache() il codice compilato si riusa fra un processo e l'altro.
// Dove (revisione di sicurezza, 10/12/2026): una cartella per utente FUORI da ogni repository e workspace —
// $CLAUDE_PLUGIN_DATA/node-compile se Claude Code la fornisce, altrimenti %LOCALAPPDATA%\jvc\node-compile (Windows) o
// ~/.cache/jvc/node-compile. Prima stava in <workspace o CLAUDE_PROJECT_DIR>/.jvc/cache: Node verifica le voci con un
// crc32 (non crittografico), quindi un repository aperto in Claude Code con voci preparate in .jvc/cache/node-compile
// avrebbe fatto eseguire il proprio bytecode dentro il processo dei guard (aggirandoli). La cartella per utente ha la
// stessa protezione della copia installata del plugin (~/.claude/plugins), che chi scrive nel profilo potrebbe già
// alterare. Mai dentro il workspace, il progetto o la radice del plugin; mai percorsi UNC. Su POSIX: cartella 0700
// dell'utente corrente, altrimenti niente cache. Node la invalida da sé quando cambia il sorgente o la versione di Node.
// Fail-open per costruzione: qualunque errore ⇒ nessuna cache, l'hook prosegue identico. JVC_NO_COMPILE_CACHE=1 la spegne.
// Solo moduli built-in: si carica prima di tutto il resto.
import { enableCompileCache } from "node:module";
import { mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const isUnc = (p) => /^[\\/]{2}/.test(String(p));
const norm = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
const inside = (child, parent) => { const r = relative(norm(parent), norm(child)); return r === "" || (!!r && !r.startsWith("..") && !isAbsolute(r)); };

export function compileCacheDir(env = process.env) {
  const base = env.CLAUDE_PLUGIN_DATA ? env.CLAUDE_PLUGIN_DATA
    : process.platform === "win32" && env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "jvc")
    : join(homedir(), ".cache", "jvc");
  if (!base || isUnc(base) || !isAbsolute(base)) return null;
  const dir = resolve(base, "node-compile");
  // mai dentro un'area che un repository o il workspace possono portare con sé
  for (const root of [env.JVC_WORKSPACE, env.CLAUDE_PROJECT_DIR, PLUGIN_ROOT]) if (root && inside(dir, root)) return null;
  return dir;
}

export function enableHookCompileCache(env = process.env) {
  try {
    if (env.JVC_NO_COMPILE_CACHE === "1" || typeof enableCompileCache !== "function") return null;
    const dir = compileCacheDir(env);
    if (!dir) return null;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32" && typeof process.getuid === "function") {
      const st = statSync(dir);
      if (st.uid !== process.getuid() || (st.mode & 0o022) !== 0) return null;   // di un altro utente o scrivibile da altri
    }
    return enableCompileCache(dir);
  } catch { return null; }
}
