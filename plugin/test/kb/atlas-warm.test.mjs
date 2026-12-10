// Punto 9 (c) del piano velocità/stabilità (10/12/2026): SessionStart lancia il riscaldamento delle cache dell'Atlas in un
// processo staccato (mai atteso, mai un blocco); lo script riempie le cache e lascia la traccia del suo esito.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, mkdtempSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { handle } from "../../hooks/scripts/session-context.mjs";
import { writeDraft } from "../../scripts/kb/atlas-write.mjs";
import { atlasIndex } from "../../scripts/chrome/atlas.mjs";
import { warmLockFile } from "../../scripts/kb/atlas-warm.mjs";
import { ROOT, mkWs, seedSession } from "../helpers/hook-env.mjs";

const WARM = join(ROOT, "scripts", "kb", "atlas-warm.mjs");
const emptyClaude = () => realpathSync.native(mkdtempSync(join(tmpdir(), "jvc-warm-claude-")));
const fakeSpawn = (calls, { fail = false } = {}) => (cmd, args, opts) => {
  if (fail) throw new Error("spawn non disponibile");
  calls.push({ cmd, args, opts });
  return { on() {}, unref() { calls.at(-1).unref = true; } };
};
const ctx = (r) => r?.hookSpecificOutput?.additionalContext ?? "";

test("SessionStart con cliente e scope ⇒ riscaldamento staccato (detached, stdio ignore, unref); niente con JVC_NO_WARM=1, senza cartella dei SEL o se spawn fallisce", () => {
  const ws = mkWs();
  seedSession(ws, { sid: "warm-1", scope: "CAT" });
  mkdirSync(join(ws, "customers", "ACME", "kb", "scopes", "CAT", "selectors"), { recursive: true });
  const env = { JVC_WORKSPACE: ws, CLAUDE_PLUGIN_ROOT: ROOT, CLAUDE_CONFIG_DIR: emptyClaude() };
  const calls = [];
  const r = handle({ session_id: "warm-1", source: "startup", cwd: ws }, env, { spawn: fakeSpawn(calls) });
  assert.match(ctx(r), /Carica la skill agent-manager/);
  assert.equal(calls.length, 1);
  const [c] = calls;
  assert.equal(c.cmd, process.execPath);
  assert.equal(realpathSync.native(c.args[0]), realpathSync.native(WARM));
  assert.deepEqual(c.args.slice(1), ["--workspace", ws, "--customer", "ACME", "--scope", "CAT"]);
  assert.equal(c.opts.detached, true);
  assert.equal(c.opts.stdio, "ignore");
  assert.equal(c.opts.windowsHide, true);
  assert.equal(c.unref, true);
  const none = [];
  handle({ session_id: "warm-1", source: "startup", cwd: ws }, { ...env, JVC_NO_WARM: "1" }, { spawn: fakeSpawn(none) });
  assert.equal(none.length, 0);
  const ws2 = mkWs();
  seedSession(ws2, { sid: "warm-2", scope: "CAT" });
  handle({ session_id: "warm-2", source: "startup", cwd: ws2 }, { ...env, JVC_WORKSPACE: ws2 }, { spawn: fakeSpawn(none) });
  assert.equal(none.length, 0, "senza cartella dei SEL non si lancia nulla");
  const failed = handle({ session_id: "warm-1", source: "startup", cwd: ws }, env, { spawn: fakeSpawn([], { fail: true }) });
  assert.match(ctx(failed), /Carica la skill agent-manager/, "uno spawn che fallisce non ferma il SessionStart");
});

test("atlas-warm: riempie le cache (con l'ora della verifica) e traccia l'esito; un riscaldamento in corso (lock fresco) ⇒ saltato; exit sempre 0", () => {
  const ws = realpathSync.native(mkdtempSync(join(tmpdir(), "jvc-warm-")));
  mkdirSync(join(ws, "customers", "ACME"), { recursive: true });
  writeDraft({ ws, customer: "ACME", scope: "P2P", draft: { page: { signature: "/po#x", title: "Ordine" }, items: [{ type: "SEL", label: "Salva", role: "button" }, { type: "SEL", label: "Invia", role: "button" }] } });
  mkdirSync(join(ws, ".jvc", "cache"), { recursive: true });
  writeFileSync(warmLockFile(ws, "ACME", "P2P"), "123");
  const run = () => spawnSync(process.execPath, [WARM, "--workspace", ws, "--customer", "ACME", "--scope", "P2P"], { encoding: "utf8", timeout: 60000 });
  const busy = run();
  assert.equal(busy.status, 0, busy.stderr);
  const log = () => readFileSync(join(ws, ".jvc", "cache", "atlas-warm.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(log().at(-1).skipped, "riscaldamento già in corso");
  assert.ok(!readdirSync(join(ws, ".jvc", "cache")).some((f) => f.startsWith("atlas-entry-")), "nessuna cache finché il lock è fresco");
  // lock tolto ⇒ riscaldamento
  unlinkSync(warmLockFile(ws, "ACME", "P2P"));
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  const last = log().at(-1);
  assert.equal(last.ok, true, JSON.stringify(last));
  assert.equal(last.entries, 2);
  assert.equal(last.selectors, 2);
  assert.ok(!existsSync(warmLockFile(ws, "ACME", "P2P")), "lock tolto alla fine");
  const entry = readdirSync(join(ws, ".jvc", "cache")).find((f) => f.startsWith("atlas-entry-"));
  const c = JSON.parse(readFileSync(join(ws, ".jvc", "cache", entry), "utf8"));
  assert.ok(Number.isFinite(c.dm) && Number.isFinite(c.vt), "verifica completa registrata: la prima lettura di pagina usa la cache");
  assert.equal(atlasIndex(ws, "ACME", "P2P").length, 2);
  const bad = spawnSync(process.execPath, [WARM, "--workspace", ws, "--customer", "acme", "--scope", "P2P"], { encoding: "utf8" });
  assert.equal(bad.status, 0);
  assert.equal(log().at(-1).skipped, "parametri non validi");
});
