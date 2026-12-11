// 11/12/2026 — punti aperti, punto 6: cartella dei plugin di Claude Code.
// Documentazione ufficiale (code.claude.com/docs/en/env-vars): «CLAUDE_CODE_PLUGIN_CACHE_DIR — Override the plugins root
// directory. Despite the name, this sets the parent directory, not the cache itself: marketplaces and the plugin cache live
// in subdirectories under this path. Defaults to ~/.claude/plugins»; plugins/loading («Find plugins on disk»): la radice
// dei plugin è ~/.claude/plugins salvo CLAUDE_CODE_PLUGIN_CACHE_DIR; CLAUDE_CONFIG_DIR sposta impostazioni, cronologia e
// plugin. hooks/lib/plugin-version.mjs (claudePluginsDir, usata da doctor plugin-version, SessionStart e plugin-drift)
// ignorava CLAUDE_CODE_PLUGIN_CACHE_DIR.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { claudePluginsDir, marketplaceCopies } from "../../hooks/lib/plugin-version.mjs";

const HOME = { USERPROFILE: "C:\\Utenti\\prova", HOME: "/home/prova" };

test("claudePluginsDir: CLAUDE_CODE_PLUGIN_CACHE_DIR (la radice stessa) > CLAUDE_CONFIG_DIR/plugins > ~/.claude/plugins", () => {
  const cache = mkdtempSync(join(tmpdir(), "plugins-root-"));
  const cfg = mkdtempSync(join(tmpdir(), "claude-config-"));
  assert.equal(claudePluginsDir({ ...HOME, CLAUDE_CODE_PLUGIN_CACHE_DIR: cache }), resolve(cache), "la radice, non <radice>/cache");
  assert.equal(claudePluginsDir({ ...HOME, CLAUDE_CODE_PLUGIN_CACHE_DIR: cache, CLAUDE_CONFIG_DIR: cfg }), resolve(cache), "vince su CLAUDE_CONFIG_DIR");
  assert.equal(claudePluginsDir({ ...HOME, CLAUDE_CONFIG_DIR: cfg }), resolve(cfg, "plugins"));
  assert.equal(claudePluginsDir({ ...HOME, CLAUDE_CODE_PLUGIN_CACHE_DIR: "" }), join(HOME.USERPROFILE, ".claude", "plugins"), "vuota ⇒ ignorata");
  assert.equal(claudePluginsDir({ ...HOME }), join(HOME.USERPROFILE, ".claude", "plugins"));
});

test("marketplaceCopies legge i marketplace sotto CLAUDE_CODE_PLUGIN_CACHE_DIR", () => {
  const root = mkdtempSync(join(tmpdir(), "plugins-root-"));
  const plug = join(root, "marketplaces", "mio-mk", "plugin");
  mkdirSync(join(plug, ".claude-plugin"), { recursive: true });
  writeFileSync(join(plug, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "jaggaer-virtual-consultant", version: "9.9.9" }));
  writeFileSync(join(root, "known_marketplaces.json"), JSON.stringify({ "mio-mk": { installLocation: join(root, "marketplaces", "mio-mk") } }));
  const copies = marketplaceCopies("jaggaer-virtual-consultant", { ...HOME, CLAUDE_CODE_PLUGIN_CACHE_DIR: root });
  assert.ok(copies.some((c) => c.version === "9.9.9"), JSON.stringify(copies));
});
