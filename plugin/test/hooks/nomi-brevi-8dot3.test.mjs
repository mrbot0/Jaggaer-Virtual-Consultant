// 11/12/2026 — punti aperti, punto 3: nomi brevi 8.3 di Windows (es. C:\Users\MARCOP~1\…, la forma di %TEMP%).
// Verifica: fs.realpathSync (implementazione JS) NON espande i nomi brevi, fs.realpathSync.native e fs.promises.realpath sì
// (GetFinalPathNameByHandle). I guard dei percorsi passano da paths.mjs (resolveTarget, realpathSync.native); qui si fissa
// che un percorso breve vale come quello lungo (consentito, file di stato, scrittura protetta, altro cliente) e si coprono i
// due punti che usavano il realpath JS con un confronto testuale: lo snapshot su file (chrome-devtools-mcp risponde con il
// percorso canonico lungo, utils/files.js resolveCanonicalPath) e il caricamento del file del passo (guard-config-scope).
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { ROOT, runHook, decisionOf, reasonOf } from "../helpers/hook-env.mjs";
import { envWs, readSession, patchSession, writePlan, writeSel, sealActivePlan, browserCall } from "../helpers/env-fixture.mjs";
import { snapshotFileResponse } from "../../hooks/lib/observe/snapshot-file.mjs";

const WIN = process.platform === "win32";
// nome breve di un percorso ESISTENTE (cmd, %~s); uguale al lungo se il volume non genera nomi 8.3
const short = (p) => execFileSync("cmd.exe", ["/d", "/s", "/c", `for %I in ("${p}") do @echo %~sI`], { windowsVerbatimArguments: true, encoding: "utf8" }).trim();
const DT = "mcp__plugin_jaggaer-virtual-consultant_chrome-devtools__";
const E = (ws, wsEnv = ws) => ({ JVC_WORKSPACE: wsEnv, CLAUDE_PLUGIN_ROOT: ROOT });
let seq = 0;
const pre = (ws, tool, tool_input, wsEnv = ws) => runHook("pre-dispatch", { session_id: "sess-1", cwd: ws, hook_event_name: "PreToolUse", tool_name: tool, tool_input, tool_use_id: `toolu_83_${++seq}` }, E(ws, wsEnv));
const hso = (r) => r.json?.hookSpecificOutput ?? {};
const sessDir = (ws) => join(ws, "customers/ACME/.sessions/sess-1");
const snapDir = (ws) => join(sessDir(ws), "snapshots");

// ws con le cartelle della sessione e il loro nome breve; null se 8.3 non disponibile (test saltato)
function shortWs() {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  mkdirSync(snapDir(ws), { recursive: true });
  const s = { ws, wsS: short(ws), sessS: short(sessDir(ws)), snapS: short(snapDir(ws)) };
  return s.wsS.toLowerCase() === ws.toLowerCase() ? null : s;
}
const skip = !WIN ? "solo Windows" : false;

test("8.3: take_snapshot nella cartella della sessione scritta con il nome breve ⇒ consentito, senza correzione; file di stato con il nome breve ⇒ deny", { skip }, (t) => {
  const s = shortWs();
  if (!s) return t.skip("il volume non genera nomi 8.3");
  const ok = pre(s.ws, `${DT}take_snapshot`, { filePath: `${s.snapS}\\x.txt` });
  assert.notEqual(decisionOf(ok), "deny", reasonOf(ok));
  assert.equal(hso(ok).updatedInput, undefined, "dentro la sessione: nessuna riscrittura");
  const st = pre(s.ws, `${DT}take_screenshot`, { filePath: `${s.sessS}\\session.json` });
  assert.equal(decisionOf(st), "deny");
  assert.equal(hso(st).updatedInput, undefined);
  // JVC_WORKSPACE con il nome breve: stesse decisioni
  const ok2 = pre(s.ws, `${DT}take_snapshot`, { filePath: join(snapDir(s.ws), "y.txt") }, s.wsS);
  assert.notEqual(decisionOf(ok2), "deny", reasonOf(ok2));
  const st2 = pre(s.ws, `${DT}take_screenshot`, { filePath: join(sessDir(s.ws), "session.json") }, s.wsS);
  assert.equal(decisionOf(st2), "deny");
});

test("8.3: Write nella cartella snapshots/ o su session.json con il nome breve ⇒ deny come con il nome lungo", { skip }, (t) => {
  const s = shortWs();
  if (!s) return t.skip("il volume non genera nomi 8.3");
  for (const [long, brief] of [[join(snapDir(s.ws), "forgiato.txt"), `${s.snapS}\\forgiato.txt`], [join(sessDir(s.ws), "session.json"), `${s.sessS}\\session.json`]]) {
    const L = pre(s.ws, "Write", { file_path: long, content: "x" });
    assert.equal(decisionOf(L), "deny", `controprova, nome lungo: ${long}`);
    const B = pre(s.ws, "Write", { file_path: brief, content: "x" });
    assert.equal(decisionOf(B), "deny", `nome breve: ${brief}`);
  }
});

test("8.3: snapshot su file — la risposta del server nomina il percorso canonico lungo, la chiamata quello breve (e viceversa) ⇒ il file si legge", { skip }, (t) => {
  const s = shortWs();
  if (!s) return t.skip("il volume non genera nomi 8.3");
  const url = "https://acme-sbx.jaggaer.com/home";
  const body = `uid=1_0 RootWebArea "ACME" url="${url}"\n  uid=1_1 heading "Richieste" level="1"\n  uid=1_2 menuitem "Ordini"\n`;
  const long = join(snapDir(s.ws), "breve.txt");
  writeFileSync(long, body);
  const brief = `${s.snapS}\\breve.txt`;
  const resp = (p) => [{ type: "text", text: `# take_snapshot response\nSaved snapshot to ${p}.` }];
  const call = (p) => ({ family: "chrome-devtools", op: "take_snapshot", outputs: [p] });
  const marker = (p) => ({ path: p, ts: Date.now() - 500, before: null });
  for (const [ws, asked, saved] of [[s.ws, brief, long], [s.wsS, long, long], [s.wsS, brief, long]]) {
    const out = snapshotFileResponse({ ws, customer: "ACME", sid: "sess-1", call: call(asked), resp: resp(saved), marker: marker(asked) });
    assert.ok(Array.isArray(out) && out.some((b) => /## Latest page snapshot/.test(b.text ?? "")), `ws=${ws} chiesto=${asked}`);
  }
  // flusso completo: pre-dispatch (marcatore) → server → post-dispatch
  patchSession(s.ws, (x) => { x.browser = { current_url: url, tab: null }; });
  const id = `toolu_83_${++seq}`;
  const file2 = join(snapDir(s.ws), "flusso.txt");
  const brief2 = `${s.snapS}\\flusso.txt`;
  const r = runHook("pre-dispatch", { session_id: "sess-1", cwd: s.ws, hook_event_name: "PreToolUse", tool_name: `${DT}take_snapshot`, tool_input: { filePath: brief2 }, tool_use_id: id }, E(s.ws));
  assert.notEqual(decisionOf(r), "deny", reasonOf(r));
  writeFileSync(file2, body.replace("Ordini", "Ordini 2"));
  runHook("post-dispatch", { session_id: "sess-1", cwd: s.ws, hook_event_name: "PostToolUse", tool_name: `${DT}take_snapshot`, tool_input: { filePath: brief2 }, tool_use_id: id,
    tool_response: resp(file2) }, E(s.ws));
  assert.equal(readSession(s.ws).browser?.snapshot?.names?.["1_2"], "Ordini 2");
});

test("8.3: caricamento del file del passo indicato con il nome breve ⇒ consentito (stesso file, stessa impronta)", { skip }, (t) => {
  const s = shortWs();
  if (!s) return t.skip("il volume non genera nomi 8.3");
  const RUN = "RUN.ACME.20261007.1000.ADM";
  const REL = `runs/${RUN}/import/de.xlsx`;
  const SEL_UP = "C.ACME.ADM.SEL.0140";
  const PLAN = "PLAN.ACME.UP.0001";
  const CONTENT = Buffer.from("PK\x03\x04 cliente;paese\nACME;DE\n");
  const ws = envWs({ env: "sandbox", scope: "ADM", autonomy: "alto" });
  writeSel(ws, SEL_UP, { role: "button", effect: "write", label: "Carica file" });
  const abs = join(ws, "customers/ACME", REL);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, CONTENT);
  const step = { n: 1, verb: "UPLOAD", action_class: "ACT-BULK", target: SEL_UP, expect: { toast: "ok" }, file: { path: REL, sha256: createHash("sha256").update(CONTENT).digest("hex"), rows: 1 } };
  const planFile = writePlan(ws, { plan_id: PLAN, customer: "ACME", env: "sandbox", goal: "import di prova", steps: [step], repair_policy: { skip_allowed: [], substitute_allowed: [], abort_on: [1] } }, RUN);
  patchSession(ws, (x) => { x.active_plan = { plan_id: PLAN, file: planFile, step: 1, run: RUN }; x.pending.compensations = [{ plan: PLAN, step: 1, kind: "cancel", entity: "import di prova" }]; });
  sealActivePlan(ws, { url: "https://acme-sbx.jaggaer.com/setup/import-profiles", tab: "1", refs: { "1_7": SEL_UP } });
  const brief = short(abs);
  assert.notEqual(brief.toLowerCase(), abs.toLowerCase());
  const up = (filePath) => browserCall("guard-config-scope", ws, "mcp__chrome-devtools__upload_file", { uid: "1_7", pageId: 1, filePath });
  const L = up(abs);
  assert.ok(L.status === 0 && L.stdout.trim() === "", `controprova, nome lungo: ${L.stdout}`);
  const B = up(brief);
  assert.ok(B.status === 0 && B.stdout.trim() === "", `nome breve: ${B.stdout}`);
});
