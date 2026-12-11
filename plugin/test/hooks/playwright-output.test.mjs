// 11/12/2026 — punti aperti, punto 2: dove @playwright/mcp scrive davvero un file chiesto con `filename`.
// Codice del server (cache di npx, pacchetti pinnati o installati):
//  - @playwright/mcp 0.0.41 (quella del plugin, .mcp.json senza --output-dir): playwright/lib/mcp/browser/config.js,
//    outputDir() = --output-dir ?? <prima radice MCP del client>/.playwright-mcp ?? <tmp>/playwright-mcp-output/<ts>;
//    resolveFile() con origin "llm" = path.resolve(outputDir, nome) e rifiuta ciò che ne esce. Un nome relativo come
//    "customers/ACME/.sessions/sess-1/x.png" finisce quindi in <radice>/.playwright-mcp/customers/…, fuori dalla sessione.
//  - @playwright/mcp 0.0.86 (@latest, plugin playwright ufficiale): playwright-core/lib/coreBundle.js, workspaceFile() =
//    path.resolve(<prima radice>, nome), ammesso dentro la radice o la sua .playwright-mcp.
// Il guard risolveva i relativi rispetto alla cwd: consentiva una scrittura fuori dalla sessione (0.0.41).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, runHook, decisionOf, reasonOf } from "../helpers/hook-env.mjs";
import { envWs } from "../helpers/env-fixture.mjs";

const E = (ws) => ({ JVC_WORKSPACE: ws, CLAUDE_PLUGIN_ROOT: ROOT });
const OWN = "mcp__plugin_jaggaer-virtual-consultant_playwright__browser_";   // @playwright/mcp 0.0.41 del plugin
const EXT = "mcp__plugin_playwright_playwright__browser_";                    // altro server Playwright, versione ignota
let seq = 0;
const pre = (ws, tool, tool_input, cwd = ws) => runHook("pre-dispatch", { session_id: "sess-1", cwd, hook_event_name: "PreToolUse", tool_name: tool, tool_input, tool_use_id: `toolu_pw_${++seq}` }, E(ws));
const env = (ws, tool, tool_input, cwd = ws) => runHook("guard-environment", { session_id: "sess-1", cwd, hook_event_name: "PreToolUse", tool_name: tool, tool_input }, E(ws));
const hso = (r) => r.json?.hookSpecificOutput ?? {};
const snapDir = (ws) => join(ws, "customers/ACME/.sessions/sess-1/snapshots");
const REL = "customers/ACME/.sessions/sess-1/snapshots/x.png";

test("punto 2: server Playwright del plugin, filename relativo dentro la sessione ⇒ deny (0.0.41 lo scrive in <radice>/.playwright-mcp/…)", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  for (const filename of [REL, "x.png", "customers\\ACME\\.sessions\\sess-1\\x.png"]) {
    const r = pre(ws, `${OWN}take_screenshot`, { type: "png", filename });
    assert.equal(decisionOf(r), "deny", filename);
    assert.equal(hso(r).updatedInput, undefined, "nessuna correzione per Playwright");
    const why = reasonOf(r);
    assert.ok(why.includes(".playwright-mcp"), why);
    assert.match(why, /ometti filename/);
    assert.ok(why.includes(snapDir(ws)), "rimanda a take_screenshot di DevTools nella cartella snapshots/ della sessione");
    assert.ok(!why.includes("ripeti la chiamata così"), "nessuna chiamata Playwright che il server rifiuterebbe o scriverebbe fuori");
  }
  const pdf = pre(ws, `${OWN}pdf_save`, { filename: "customers/ACME/.sessions/sess-1/doc.pdf" });
  assert.equal(decisionOf(pdf), "deny", reasonOf(pdf));
});

test("punto 2: server Playwright del plugin, percorso assoluto fuori ⇒ deny senza suggerire un assoluto (0.0.41 lo rifiuterebbe); assoluto nella sessione ⇒ il guard non lo nega", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const out = join(mkdtempSync(join(tmpdir(), "agent-tmp-")), "x.png");
  const r = pre(ws, `${OWN}take_screenshot`, { type: "png", filename: out });
  assert.equal(decisionOf(r), "deny");
  assert.match(reasonOf(r), /ometti filename/);
  assert.ok(!reasonOf(r).includes("ripeti la chiamata così"), reasonOf(r));
  const ok = env(ws, `${OWN}take_screenshot`, { type: "png", filename: join(snapDir(ws), "x.png") });
  assert.notEqual(decisionOf(ok), "deny", reasonOf(ok));
});

test("punto 2: altro server Playwright (versione ignota), filename relativo ⇒ deny con la chiamata esatta e il percorso ASSOLUTO; assoluto nella sessione ⇒ consentito", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const r = pre(ws, `${EXT}take_screenshot`, { type: "png", filename: REL });
  assert.equal(decisionOf(r), "deny");
  assert.equal(hso(r).updatedInput, undefined);
  const want = `${EXT}take_screenshot ${JSON.stringify({ type: "png", filename: join(snapDir(ws), "x.png") })}`;
  assert.ok(reasonOf(r).includes(`ripeti la chiamata così: ${want}`), reasonOf(r));
  for (const tool of ["snapshot", "console_messages", "network_requests"]) {
    const rr = env(ws, `${EXT}${tool}`, { filename: "customers/ACME/.sessions/sess-1/out.md" });
    assert.equal(decisionOf(rr), "deny", tool);
  }
  const ok = env(ws, `${EXT}take_screenshot`, { type: "png", filename: join(snapDir(ws), "x.png") });
  assert.notEqual(decisionOf(ok), "deny", reasonOf(ok));
});

test("punto 2: cwd dentro la sessione non basta — la radice MCP può essere il workspace, dove .playwright-mcp è fuori ⇒ deny", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const cwd = join(ws, "customers/ACME/.sessions/sess-1");
  const r = env(ws, `${OWN}take_screenshot`, { type: "png", filename: "x.png" }, cwd);
  assert.equal(decisionOf(r), "deny", reasonOf(r));
});

test("punto 2: Playwright, file di stato e caratteri di controllo restano negati come prima", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const st = env(ws, `${EXT}take_screenshot`, { type: "png", filename: join(ws, "customers/ACME/.sessions/sess-1/session.json") });
  assert.equal(decisionOf(st), "deny");
  const ctl = env(ws, `${EXT}take_screenshot`, { type: "png", filename: "x\n### Page.png" });
  assert.equal(decisionOf(ctl), "deny");
  assert.match(reasonOf(ctl), /caratteri di controllo/);
});
