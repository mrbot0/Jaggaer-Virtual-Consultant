// Punto 10 del piano velocità/stabilità (10/12/2026): la sessione girava col plugin installato 3.0.0 mentre il repository
// era alla 3.4.0, senza alcun avviso. Causa: il controllo confrontava la versione in uso con la sola copia del marketplace
// clonata da Claude Code, ferma al 30/10 (aggiornamento automatico spento, default per i marketplace di terze parti) e quindi
// anch'essa 3.0.0 ⇒ verde. Ora: un checkout del plugin che contiene il workspace con una versione più nuova, o una copia del
// marketplace più nuova, ⇒ avviso in testa al SessionStart (anche come systemMessage) con i comandi esatti, doctor rosso se
// manca una versione minore o maggiore, giallo per una patch; un marketplace fermo da più di 7 giorni ⇒ giallo «non
// verificabile» con il comando per aggiornarlo.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPluginVersion } from "../../scripts/admin/doctor.mjs";
import { pluginDrift } from "../../scripts/admin/plugin-drift.mjs";
import { ROOT, runHook } from "../helpers/hook-env.mjs";

const NAME = "jaggaer-virtual-consultant";
const VERSION = JSON.parse(readFileSync(join(ROOT, ".claude-plugin", "plugin.json"), "utf8")).version;
const [MA, MI, PA] = VERSION.split(".").map(Number);
const MINOR_UP = `${MA}.${MI + 1}.0`;
const PATCH_UP = `${MA}.${MI}.${PA + 1}`;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const DAY = 86400000;
const NOW = new Date("2026-12-10T12:00:00Z");

function fakeClaude(version, { lastUpdated = null, autoUpdate, settingsAutoUpdate } = {}) {
  const cfg = realpathSync.native(mkdtempSync(join(tmpdir(), "jvc-drift-claude-")));
  const loc = join(cfg, "plugins", "marketplaces", "jaggaer-vc");
  mkdirSync(join(loc, ".claude-plugin"), { recursive: true });
  mkdirSync(join(loc, "plugin", ".claude-plugin"), { recursive: true });
  writeFileSync(join(loc, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "jaggaer-vc", owner: { name: "x" }, plugins: [{ name: NAME, source: "./plugin" }] }));
  writeFileSync(join(loc, "plugin", ".claude-plugin", "plugin.json"), JSON.stringify({ name: NAME, version }));
  const entry = { source: { source: "git", url: "https://example.invalid/x.git" }, installLocation: loc, ...(lastUpdated ? { lastUpdated } : {}), ...(autoUpdate === undefined ? {} : { autoUpdate }) };
  writeFileSync(join(cfg, "plugins", "known_marketplaces.json"), JSON.stringify({ "jaggaer-vc": entry }));
  if (settingsAutoUpdate !== undefined) writeFileSync(join(cfg, "settings.json"), JSON.stringify({ extraKnownMarketplaces: { "jaggaer-vc": { source: { source: "git", url: "https://example.invalid/x.git" }, autoUpdate: settingsAutoUpdate } } }));
  return cfg;
}
// checkout del repository con il plugin alla versione data e il workspace JVC dentro (come <repo>/knowledge)
function checkout(version, { name = NAME } = {}) {
  const repo = realpathSync.native(mkdtempSync(join(tmpdir(), "jvc-drift-repo-")));
  mkdirSync(join(repo, "plugin", ".claude-plugin"), { recursive: true });
  writeFileSync(join(repo, "plugin", ".claude-plugin", "plugin.json"), JSON.stringify({ name, version }));
  const ws = join(repo, "knowledge");
  for (const d of [".jvc/sessions", "customers/ACME/kb", "product/kb"]) mkdirSync(join(ws, d), { recursive: true });
  return { repo, ws, pluginDir: join(repo, "plugin") };
}

test("checkout che contiene il workspace con una versione minore più nuova ⇒ rosso, comandi esatti (marketplace, update, --plugin-dir)", () => {
  const { ws, pluginDir } = checkout(MINOR_UP);
  const cfg = fakeClaude(VERSION);
  const d = pluginDrift(ROOT, { ws, env: { CLAUDE_CONFIG_DIR: cfg }, now: NOW });
  assert.equal(d.status, "red", JSON.stringify(d));
  assert.equal(d.prominent, true);
  assert.match(d.detail, new RegExp(`in uso ${esc(VERSION)}.*checkout ${esc(pluginDir)}.*${esc(MINOR_UP)}`));
  assert.ok(d.commands.includes("claude plugin marketplace update jaggaer-vc"), d.commands.join(" | "));
  assert.ok(d.commands.includes(`claude plugin update ${NAME}@jaggaer-vc`), d.commands.join(" | "));
  assert.ok(d.commands.includes(`claude --plugin-dir "${pluginDir}"`), d.commands.join(" | "));
  const c = checkPluginVersion(ROOT, { CLAUDE_CONFIG_DIR: cfg }, { ws, now: NOW });
  assert.equal(c.status, "red");
  assert.match(c.fix, /claude plugin update jaggaer-virtual-consultant@jaggaer-vc/);
});

test("checkout con una patch più nuova ⇒ giallo; stessa versione, più vecchia o di un altro plugin ⇒ nessuna deriva", () => {
  const cfg = fakeClaude(VERSION);
  assert.equal(pluginDrift(ROOT, { ws: checkout(PATCH_UP).ws, env: { CLAUDE_CONFIG_DIR: cfg }, now: NOW }).status, "yellow");
  for (const co of [checkout(VERSION), checkout("0.0.1"), checkout(MINOR_UP, { name: "altro-plugin" })]) {
    const d = pluginDrift(ROOT, { ws: co.ws, env: { CLAUDE_CONFIG_DIR: cfg }, now: NOW });
    assert.equal(d.status, "green", JSON.stringify(d));
    assert.equal(d.prominent, false);
  }
});

test("copia del marketplace più nuova: minore ⇒ rosso, patch ⇒ giallo, entrambi in evidenza con i comandi", () => {
  const ws = checkout("0.0.1").ws;
  const red = pluginDrift(ROOT, { ws, env: { CLAUDE_CONFIG_DIR: fakeClaude(MINOR_UP) }, now: NOW });
  assert.equal(red.status, "red");
  assert.match(red.detail, new RegExp(`reinstalla il plugin: la copia in uso è ${esc(VERSION)}, disponibile ${esc(MINOR_UP)}`));
  assert.ok(red.commands.includes(`claude plugin update ${NAME}@jaggaer-vc`));
  const yellow = pluginDrift(ROOT, { ws, env: { CLAUDE_CONFIG_DIR: fakeClaude(PATCH_UP) }, now: NOW });
  assert.equal(yellow.status, "yellow");
  assert.equal(yellow.prominent, true);
});

test("marketplace fermo da più di 7 giorni ⇒ giallo «non verificabile» col comando; recente o senza data ⇒ verde", () => {
  const ws = checkout("0.0.1").ws;
  const old = new Date(NOW.getTime() - 41 * DAY).toISOString();
  const stale = pluginDrift(ROOT, { ws, env: { CLAUDE_CONFIG_DIR: fakeClaude(VERSION, { lastUpdated: old }) }, now: NOW });
  assert.equal(stale.status, "yellow", JSON.stringify(stale));
  assert.equal(stale.prominent, false);
  assert.match(stale.detail, /non verificabile.*jaggaer-vc.*41 giorni.*aggiornamento automatico spento/);
  assert.ok(stale.commands.includes("claude plugin marketplace update jaggaer-vc"));
  const on = pluginDrift(ROOT, { ws, env: { CLAUDE_CONFIG_DIR: fakeClaude(VERSION, { lastUpdated: old, settingsAutoUpdate: true }) }, now: NOW });
  assert.match(on.detail, /aggiornamento automatico attivo/);
  const fresh = new Date(NOW.getTime() - 2 * DAY).toISOString();
  assert.equal(pluginDrift(ROOT, { ws, env: { CLAUDE_CONFIG_DIR: fakeClaude(VERSION, { lastUpdated: fresh }) }, now: NOW }).status, "green");
  assert.equal(pluginDrift(ROOT, { ws, env: { CLAUDE_CONFIG_DIR: fakeClaude(VERSION) }, now: NOW }).status, "green");
});

test("file illeggibili o assenti ⇒ nessuna eccezione (marketplace e checkout rotti)", () => {
  const co = checkout(MINOR_UP);
  writeFileSync(join(co.pluginDir, ".claude-plugin", "plugin.json"), "{ rotto");
  const cfg = fakeClaude(VERSION);
  writeFileSync(join(cfg, "plugins", "known_marketplaces.json"), "{ rotto");
  const d = pluginDrift(ROOT, { ws: co.ws, env: { CLAUDE_CONFIG_DIR: cfg }, now: NOW });
  assert.ok(["green", "yellow"].includes(d.status), JSON.stringify(d));
  assert.doesNotThrow(() => pluginDrift(ROOT, { ws: null, env: { CLAUDE_CONFIG_DIR: join(cfg, "assente") } }));
});

test("SessionStart: workspace in un checkout più nuovo ⇒ avviso in testa al contesto e systemMessage con i comandi", () => {
  const { ws, pluginDir } = checkout(MINOR_UP);
  const r = runHook("session-context", { session_id: "drift-1", source: "startup", cwd: ws }, { JVC_WORKSPACE: ws, CLAUDE_PLUGIN_ROOT: ROOT, CLAUDE_CONFIG_DIR: fakeClaude(VERSION) });
  assert.equal(r.status, 0, r.stderr);
  const lines = (r.json?.hookSpecificOutput?.additionalContext ?? "").split("\n");
  assert.match(lines[0], /^\[jaggaer-virtual-consultant\] ATTENZIONE: PLUGIN NON AGGIORNATO/);
  assert.match(lines[0], new RegExp(esc(MINOR_UP)));
  assert.match(lines[0], /claude plugin marketplace update jaggaer-vc/);
  assert.match(lines[0], new RegExp(esc(`claude --plugin-dir "${pluginDir}"`)));
  assert.match(r.json?.systemMessage ?? "", /PLUGIN NON AGGIORNATO.*claude plugin update jaggaer-virtual-consultant@jaggaer-vc/s);
  const same = runHook("session-context", { session_id: "drift-2", source: "startup", cwd: checkout(VERSION).ws }, { JVC_WORKSPACE: checkout(VERSION).ws, CLAUDE_PLUGIN_ROOT: ROOT, CLAUDE_CONFIG_DIR: fakeClaude(VERSION) });
  assert.equal(same.status, 0, same.stderr);
  assert.equal(same.json?.systemMessage, undefined);
  assert.doesNotMatch(same.json?.hookSpecificOutput?.additionalContext ?? "", /NON AGGIORNATO/);
});
