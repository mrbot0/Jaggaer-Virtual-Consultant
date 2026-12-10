// 10/12/2026 (ciclo 2 di 4 di bug fixing, area browser, esplorazione e guard — falsi dinieghi). Difetti trovati rigiocando
// sul dispatcher del branch le chiamate reali delle sessioni di AVVA ed ENEL (transcript copiati, profili esplorazione e
// standard):
//  1. uno script del plugin con l'uscita rediretta su un file (`node <plugin>/scripts/x.mjs … > out.json`) era negato
//     («il comando cita il plugin insieme a un interprete o a una primitiva di scrittura»), anche verso la cartella
//     di lavoro della sessione;
//  2. «Clear» (svuota un filtro o un campo: «Clear», «Clear Filter», «Clear All Filters», «Clear … Textarea Input»)
//     contava come etichetta di cancellazione ⇒ click negati in esplorazione e fuori dai passi DELETE.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { runHook, runSessionCli, decisionOf, reasonOf, ROOT } from "../helpers/hook-env.mjs";
import { envWs } from "../helpers/env-fixture.mjs";
import { isDeleteLabel, isDeleteQuestion } from "../../hooks/lib/effect-labels.mjs";

const E = (ws) => ({ JVC_WORKSPACE: ws, CLAUDE_PLUGIN_ROOT: ROOT });
const R = ROOT.replace(/\\/g, "/").replace(/\/+$/, "");
const bash = (ws, command, extra = {}) => runHook("pre-dispatch", { session_id: "sess-1", cwd: ws, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, ...extra }, E(ws));

test("difetto 1: script del plugin con l'uscita rediretta su un file di lavoro ⇒ consentito (sessione principale e sub-agente)", () => {
  const ws = envWs({ env: "preprod", scope: "ADM" });
  const W = ws.replace(/\\/g, "/");
  const sess = `${W}/customers/ACME/.sessions/sess-1`;
  for (const c of [
    `node "${R}/scripts/admin/approvals.mjs" status --session sess-1 > "${sess}/out.json"`,
    `node "${R}/scripts/admin/approvals.mjs" status --session sess-1 > "${sess}/out.json" 2>&1`,
    `node "${R}/scripts/admin/approvals.mjs" status --session sess-1 2>&1 > "${sess}/out.json"`,
    `node "${R}/scripts/admin/approvals.mjs" status --session sess-1 >> "${sess}/out.json"`,
    `node "${R}/scripts/admin/approvals.mjs" status --session sess-1 2> "${sess}/err.txt"`,
    `node "${R}/scripts/admin/approvals.mjs" status --session sess-1 > customers/ACME/.sessions/sess-1/out.json`,
    `cd "${W}" && node "${R}/scripts/admin/approvals.mjs" status --session sess-1 > "${sess}/out.json"`,
    `node "$CLAUDE_PLUGIN_ROOT/scripts/admin/approvals.mjs" status --session sess-1 > "${sess}/out.json"`,
  ]) {
    const r = bash(ws, c);
    assert.notEqual(decisionOf(r), "deny", `${c}\n${reasonOf(r)}`);
  }
  const sub = bash(ws, `node "${R}/scripts/admin/approvals.mjs" status --session sess-1 > "${sess}/out.json"`, { agent_id: "a-sub-1", agent_type: "jaggaer-virtual-consultant:scope-expert" });
  assert.notEqual(decisionOf(sub), "deny", reasonOf(sub));
});

test("difetto 1: la redirezione resta negata verso file protetti, con sostituzioni o con altri comandi", () => {
  const ws = envWs({ env: "preprod", scope: "ADM" });
  const W = ws.replace(/\\/g, "/");
  const sess = `${W}/customers/ACME/.sessions/sess-1`;
  for (const c of [
    `node "${R}/scripts/admin/approvals.mjs" status > "${sess}/approvals.jsonl"`,
    `node "${R}/scripts/admin/approvals.mjs" status >> "${sess}/session.json"`,
    `node "${R}/scripts/admin/approvals.mjs" status > "${R}/hooks/lib/dispatch.mjs"`,
    `node "${R}/scripts/admin/approvals.mjs" status > "${W}/.claude/settings.json"`,
    `node "${R}/scripts/admin/approvals.mjs" status > "${W}/customers/ACME/audit/2026-12.jsonl"`,
    `node "${R}/scripts/admin/approvals.mjs" status > "${W}/customers/ACME/config/xray.yaml"`,
    `node "${R}/scripts/admin/approvals.mjs" status > "${W}/customers/BETA/kb/scopes/CAT/x.yaml"`,
    `node "${R}/scripts/admin/approvals.mjs" status > "$(echo ${sess}/approvals.jsonl)"`,
    `node "${R}/scripts/admin/approvals.mjs" status > "\${HOME}/.claude.json"`,
    `node "${R}/scripts/admin/approvals.mjs" status > \`echo x\``,
    `node "${R}/scripts/admin/approvals.mjs" status > "${sess}/out.json"; node -e "1"`,
    `node "${R}/scripts/admin/approvals.mjs" status > "${sess}/a.json" > "${sess}/approvals.jsonl"`,
    `node "${R}/scripts/admin/integrity.mjs" build > "${sess}/out.json"`,
    `node "${R}/scripts/admin/approvals.mjs" status > "${join(tmpdir(), "..", "..", ".claude", "settings.json").replace(/\\/g, "/")}"`,
  ]) assert.equal(decisionOf(bash(ws, c)), "deny", c);
});

test("difetto 2: «Clear» che svuota filtri o campi non è una cancellazione; svuotare dati sì", () => {
  for (const n of ["Clear", "Clear Filter", "Clear All Filters", "Clear Searchable Keywords Textarea Input", "Clear DocConfig_HelpText00 Textarea Input", "btnClear", "Clear search", "Clear selection"]) {
    assert.equal(isDeleteLabel(n), false, n);
  }
  for (const n of ["Clear all data", "Clear Cart", "Clear all items", "Clear attachments", "Clear History", "Delete", "Elimina riga", "Remove line", "Svuota carrello", "Cancella bozza"]) {
    assert.equal(isDeleteLabel(n), true, n);
  }
  assert.equal(isDeleteQuestion("Clear all filters?"), false);
  assert.equal(isDeleteQuestion("Do you want to clear all items?"), true);
});

// 3. argomenti fra virgolette doppie di uno script del plugin con punteggiatura comune (`?`, `&`, `#` di un URL, `(` `)` `'`
//    `,` di un titolo di pagina: `env-check.mjs --url "https://…/ssoRequest.do?ssoCode=…" --title "Login Page (Source to Pay)"`)
//    ⇒ «il comando cita il plugin insieme a un interprete»: il tokenizzatore comune rifiutava quei caratteri anche dentro le
//    virgolette. Ora, SOLO per la via rapida degli script del plugin, dentro "…" sono ammessi; restano fuori `$`, backtick,
//    `!`, i jolly, le virgolette tipografiche, un backslash in coda e ogni carattere fuori dalle virgolette.
test("difetto 3: punteggiatura dentro le virgolette doppie negli argomenti di uno script del plugin ⇒ consentito", async () => {
  const { simpleArgv, simpleNodeCall } = await import("../../hooks/lib/exact-argv.mjs");
  const ws = envWs({ env: "preprod", scope: "ADM" });
  const W = ws.replace(/\\/g, "/");
  const ec = `node "${R}/scripts/chrome/env-check.mjs" --env prep --customer ACME --snapshot "${W}/customers/ACME/.sessions/sess-1/snapshots/snap-1.txt"`;
  const ok = [
    `${ec} --url "https://acme-pre.jaggaer.com/esop/guest/ssoRequest.do?ssoCode=J1_BUYER_IDM" --json`,
    `${ec} --url "https://acme-pre.jaggaer.com/esop/guest/ssoRequest.do" --title "Login Page (Source to Pay)" --json`,
    `${ec} --url "https://acme-pre.jaggaer.com/a.do?x=1&y=2#/home" --title "Buyer's Desk, Main" --json`,
  ];
  for (const c of ok) {
    for (const extra of [{}, { agent_id: "a-sub-1", agent_type: "jaggaer-virtual-consultant:scope-expert" }]) {
      const r = bash(ws, c, extra);
      assert.notEqual(decisionOf(r), "deny", `${c}\n${reasonOf(r)}`);
    }
  }
  assert.deepEqual(simpleNodeCall(`node x.mjs --t "A (B) & C?"`, W, { quotedText: true })?.args, ["--t", "A (B) & C?"]);
  // le altre eccezioni a forma esatta (purge, riparazione del gate, comando di sessione) non cambiano
  assert.equal(simpleArgv(`node x.mjs --t "A (B)"`), null);
  assert.equal(simpleNodeCall(`node x.mjs --u "a?b"`, W), null);
  for (const c of [
    `node x.mjs --t "a $(id) b"`, "node x.mjs --t \"a `id` b\"", `node x.mjs --t "a \${HOME} b"`, `node x.mjs --t "a!b"`,
    `node x.mjs --t "a*b"`, `node x.mjs --t "a[1]"`, `node x.mjs --t "a\\" & calc & \\"b"`, `node x.mjs --t "a (b)\\"`,
    `node x.mjs --t a(b)`, `node x.mjs --t 'a (b)'`, `node x.mjs --t "a" & calc`, `node x.mjs --t "a" ; calc`, `node x.mjs --t "a\nb"`,
    `node x.mjs --t "a “b”"`, `node x.mjs --t "a"&calc&"b"`,
  ]) assert.equal(simpleArgv(c, { quotedText: true }), null, c);
});

// 4. in esplorazione (celle_cliente) un sub-agente legge la conoscenza di tutti gli scope del cliente attivo, ma la conoscenza
//    di PRODOTTO di un altro scope (product/kb/scopes/ADM da una cella SRC, i semi del plugin, product/kb/handoffs) era
//    «fuori cella» (8 dinieghi rigiocati: config-designer e scope-expert). Ora in esplorazione product/ si legge tutto; le
//    scritture restano negate (WRITE_DENY), come fuori dall'esplorazione la cella.
function exploreWs() {
  const ws = envWs({ env: "preprod", scope: "SRC" });
  const tr = join(mkdtempSync(join(tmpdir(), "c2g-")), "t.jsonl");
  writeFileSync(tr, `${JSON.stringify({ type: "user", isSidechain: false, userType: "external", message: { role: "user", content: "ESPLORA PREPROD" }, timestamp: new Date().toISOString() })}\n`);
  runHook("approval-capture", { session_id: "sess-1", cwd: ws, hook_event_name: "UserPromptSubmit", prompt: "ESPLORA PREPROD", transcript_path: tr }, E(ws));
  const r = runSessionCli(["use", "mode", "esplorazione", "--session", "sess-1"], { JVC_WORKSPACE: ws });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  for (const d of ["product/kb/scopes/ADM/checks", "product/kb/handoffs"]) mkdirSync(join(ws, d), { recursive: true });
  writeFileSync(join(ws, "product/kb/scopes/ADM/checks/S.ADM.CHK.0001.yaml"), "code: S.ADM.CHK.0001\n");
  return { ws, tr };
}
const tool = (ws, tr, tool_name, tool_input, agent = "config-designer") => runHook("pre-dispatch", { session_id: "sess-1", cwd: ws, hook_event_name: "PreToolUse", tool_name, tool_input, transcript_path: tr, agent_id: "a-sub-4", agent_type: `jaggaer-virtual-consultant:${agent}` }, E(ws));

test("difetto 4: in esplorazione un sub-agente legge la conoscenza di prodotto di ogni scope; non la scrive", () => {
  const { ws, tr } = exploreWs();
  const W = ws.replace(/\\/g, "/");
  for (const [t, i] of [
    ["Glob", { pattern: "product/kb/scopes/ADM/**/*", path: W }],
    ["Grep", { pattern: "^code:", path: `${W}/product/kb/scopes/ADM/checks` }],
    ["Read", { file_path: `${W}/product/kb/scopes/ADM/checks/S.ADM.CHK.0001.yaml` }],
    ["Glob", { pattern: "product/kb/handoffs/*ADM*", path: W }],
    ["Bash", { command: `ls "${W}/product/kb/scopes/ADM/"` }],
  ]) for (const agent of ["config-designer", "scope-expert"]) {
    const r = tool(ws, tr, t, i, agent);
    assert.notEqual(decisionOf(r), "deny", `${agent} ${t} ${JSON.stringify(i)}\n${reasonOf(r)}`);
  }
  for (const [t, i] of [
    ["Write", { file_path: `${W}/product/kb/scopes/ADM/checks/S.ADM.CHK.0002.yaml`, content: "code: x\n" }],
    ["Bash", { command: `echo x > "${W}/product/kb/scopes/ADM/checks/S.ADM.CHK.0002.yaml"` }],
    ["Glob", { pattern: "customers/BETA/kb/scopes/ADM/**/*", path: W }],
  ]) assert.equal(decisionOf(tool(ws, tr, t, i)), "deny", `${t} ${JSON.stringify(i)}`);
});

test("difetto 4: fuori dall'esplorazione la conoscenza di prodotto di un altro scope resta fuori cella", () => {
  const ws = envWs({ env: "preprod", scope: "SRC" });
  mkdirSync(join(ws, "product/kb/scopes/ADM/checks"), { recursive: true });
  const r = runHook("pre-dispatch", { session_id: "sess-1", cwd: ws, hook_event_name: "PreToolUse", tool_name: "Glob", tool_input: { pattern: "product/kb/scopes/ADM/**/*", path: ws }, agent_id: "a-sub-4", agent_type: "jaggaer-virtual-consultant:config-designer" }, E(ws));
  assert.equal(decisionOf(r), "deny");
  assert.match(reasonOf(r), /fuori cella/);
});

test("difetto 3: con la punteggiatura fra virgolette restano negati i casi pericolosi", () => {
  const ws = envWs({ env: "preprod", scope: "ADM" });
  const W = ws.replace(/\\/g, "/");
  const ec = `node "${R}/scripts/chrome/env-check.mjs" --env prep --customer ACME`;
  for (const c of [
    `${ec} --title "a (b)" ; node -e "1"`,
    `${ec} --title "a (b)" && del /q "${W}/customers"`,
    `${ec} --title "a (b) $(calc)"`,
    `${ec} --title "a (b)" > "${W}/customers/ACME/.sessions/sess-1/session.json"`,
    `${ec} --title "a (b)" -e "x"`,
    `node "${R}/scripts/admin/integrity.mjs" build --note "x (y)"`,
    `${ec} --title "a (b)" --out "${W}/.claude/settings.json"`,
  ]) assert.equal(decisionOf(bash(ws, c)), "deny", c);
});
