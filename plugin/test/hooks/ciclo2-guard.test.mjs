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
import { runHook, decisionOf, reasonOf, ROOT } from "../helpers/hook-env.mjs";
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
