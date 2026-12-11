// Revisione di sicurezza del punto 1 (10/12/2026): la cache di compilazione di Node degli hook stava in
// <workspace o CLAUDE_PROJECT_DIR>/.jvc/cache/node-compile. Node verifica le voci con un crc32, quindi un repository con
// voci preparate avrebbe fatto eseguire il proprio bytecode nel processo dei guard. Ora: cartella per utente fuori da
// workspace, progetto e plugin; mai UNC né percorsi relativi; JVC_NO_COMPILE_CACHE=1 la spegne.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { compileCacheDir, enableHookCompileCache } from "../../hooks/lib/compile-cache.mjs";
import { ROOT } from "../helpers/hook-env.mjs";

const inside = (c, p) => { const r = relative(p.toLowerCase(), c.toLowerCase()); return r === "" || (!r.startsWith("..") && !isAbsolute(r)); };

test("cache di compilazione: mai nel workspace, nel progetto o nel plugin; predefinita per utente", () => {
  const ws = realpathSync.native(mkdtempSync(join(tmpdir(), "jvc-cc-ws-")));
  const local = realpathSync.native(mkdtempSync(join(tmpdir(), "jvc-cc-local-")));
  const env = { JVC_WORKSPACE: ws, CLAUDE_PROJECT_DIR: ws, LOCALAPPDATA: local };
  const d = compileCacheDir(env);
  assert.ok(d, "una cartella per utente");
  assert.ok(!inside(d, ws), d);
  assert.ok(!inside(d, ROOT), d);
  if (process.platform === "win32") assert.equal(d, join(local, "jvc", "node-compile"));
  else assert.equal(d, join(homedir(), ".cache", "jvc", "node-compile"));
  // CLAUDE_PLUGIN_DATA ha la precedenza, ma non se cade dentro workspace, progetto o plugin
  const data = realpathSync.native(mkdtempSync(join(tmpdir(), "jvc-cc-data-")));
  assert.equal(compileCacheDir({ ...env, CLAUDE_PLUGIN_DATA: data }), join(data, "node-compile"));
  for (const bad of [join(ws, ".jvc", "cache"), ws, join(ROOT, "tmp")]) assert.equal(compileCacheDir({ ...env, CLAUDE_PLUGIN_DATA: bad }), null, bad);
  // UNC e percorsi relativi ⇒ niente cache
  for (const bad of ["\\\\host.invalid\\share\\jvc", "//host.invalid/share/jvc", "relativa/jvc"]) assert.equal(compileCacheDir({ ...env, CLAUDE_PLUGIN_DATA: bad }), null, bad);
});

test("cache di compilazione: JVC_NO_COMPILE_CACHE=1 la spegne; nessuna eccezione con cartelle impossibili", () => {
  assert.equal(enableHookCompileCache({ JVC_NO_COMPILE_CACHE: "1" }), null);
  assert.doesNotThrow(() => enableHookCompileCache({ CLAUDE_PLUGIN_DATA: "\\\\host.invalid\\share" }));
});
