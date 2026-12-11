// Revisione di sicurezza del punto 1 (10–11/12/2026): Node verifica le voci della cache di compilazione con un crc32,
// quindi chi scrive nella cartella esegue il proprio bytecode nel processo dei guard. La cache stava in
// <workspace o CLAUDE_PROJECT_DIR>/.jvc/cache/node-compile (un repository poteva portarla con sé); poi in %LOCALAPPDATA%
// (scrivibile dalla sessione). Ora: sotto ~/.claude (o CLAUDE_CONFIG_DIR, o CLAUDE_PLUGIN_DATA se sotto una cartella
// .claude), un albero che i guard negano alla sessione in scrittura con file e shell; mai in workspace, progetto o
// plugin; mai UNC né relativa; senza un segmento .claude niente cache; JVC_NO_COMPILE_CACHE=1 la spegne.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { compileCacheDir, enableHookCompileCache } from "../../hooks/lib/compile-cache.mjs";
import { ROOT, mkWs, seedSession, runHook, decisionOf } from "../helpers/hook-env.mjs";

const inside = (c, p) => { const r = relative(p.toLowerCase(), c.toLowerCase()); return r === "" || (!r.startsWith("..") && !isAbsolute(r)); };
const fakeHome = () => { const h = realpathSync.native(mkdtempSync(join(tmpdir(), "jvc-cc-home-"))); mkdirSync(join(h, ".claude"), { recursive: true }); return h; };

test("cache di compilazione: sotto ~/.claude, mai nel workspace, nel progetto o nel plugin", () => {
  const ws = realpathSync.native(mkdtempSync(join(tmpdir(), "jvc-cc-ws-")));
  const home = fakeHome();
  const env = { JVC_WORKSPACE: ws, CLAUDE_PROJECT_DIR: ws, USERPROFILE: home, HOME: home };
  const d = compileCacheDir(env);
  assert.equal(d, join(home, ".claude", "jvc", "node-compile"));
  assert.ok(!inside(d, ws) && !inside(d, ROOT), d);
  // CLAUDE_CONFIG_DIR: vale se ha un segmento .claude, altrimenti niente cache (non protetta dai guard)
  assert.equal(compileCacheDir({ ...env, CLAUDE_CONFIG_DIR: join(home, ".claude") }), join(home, ".claude", "jvc", "node-compile"));
  assert.equal(compileCacheDir({ ...env, CLAUDE_CONFIG_DIR: join(home, "altrove") }), null);
  // CLAUDE_PLUGIN_DATA: precedenza solo sotto una cartella .claude e fuori da workspace, progetto e plugin
  const data = join(home, ".claude", "plugins", "data", "jvc");
  assert.equal(compileCacheDir({ ...env, CLAUDE_PLUGIN_DATA: data }), join(data, "node-compile"));
  for (const bad of [join(home, "AppData", "Local", "jvc"), join(ws, ".claude", "x"), ws, join(ROOT, ".claude", "x"),
    "\\\\host.invalid\\share\\.claude\\jvc", "//host.invalid/share/.claude/jvc", "relativa/.claude/jvc"]) {
    assert.equal(compileCacheDir({ ...env, CLAUDE_PLUGIN_DATA: bad }), null, bad);
  }
});

test("cache di compilazione: la sessione non può scriverci (Write, Edit e shell negati dai guard)", () => {
  const ws = mkWs(); seedSession(ws);
  const home = fakeHome();
  const E = { JVC_WORKSPACE: ws, CLAUDE_PLUGIN_ROOT: ROOT, CLAUDE_CONFIG_DIR: join(home, ".claude") };
  const dir = compileCacheDir(E);
  assert.ok(dir);
  const call = (tool, input, extra = {}) => runHook("pre-dispatch", { session_id: "sess-1", cwd: ws, hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, ...extra }, E);
  for (const extra of [{}, { agent_id: "x", agent_type: "scope-expert" }]) {
    for (const [t, i] of [
      ["Write", { file_path: join(dir, "voce.bin"), content: "x" }],
      ["Edit", { file_path: join(dir, "voce.bin"), old_string: "a", new_string: "b" }],
      ["Bash", { command: `echo x > "${join(dir, "voce.bin").split("\\").join("/")}"` }],
      ["PowerShell", { command: `Set-Content -Path "${join(dir, "voce.bin")}" -Value x` }],
    ]) assert.equal(decisionOf(call(t, i, extra)), "deny", `${t} ${JSON.stringify(i)} ${JSON.stringify(extra)}`);
  }
});

test("cache di compilazione: JVC_NO_COMPILE_CACHE=1 la spegne; nessuna eccezione con cartelle impossibili", () => {
  assert.equal(enableHookCompileCache({ JVC_NO_COMPILE_CACHE: "1" }), null);
  assert.doesNotThrow(() => enableHookCompileCache({ CLAUDE_PLUGIN_DATA: "\\\\host.invalid\\share\\.claude" }));
});
