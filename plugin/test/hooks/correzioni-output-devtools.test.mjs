// 11/12/2026 — punti aperti dei rami perf-1 e perf-3, punto 1: gli altri file di output di Chrome DevTools MCP (heap
// snapshot, trace di performance, corpi delle richieste di rete, report Lighthouse, screencast dove il server lo espone) si
// correggono come take_snapshot / take_screenshot (hooks/lib/corrections.mjs): updatedInput con il percorso riscritto nella
// cartella snapshots/ della sessione, guard valutati sull'input corretto, deny vince, mai "allow", nota in additionalContext,
// evento in audit. Parametri reali verificati sullo schema esposto dal server del plugin (chrome-devtools-mcp 1.9.0 di .mcp.json)
// e sul suo codice: take_heapsnapshot{filePath}, performance_start_trace / performance_stop_trace{filePath},
// get_network_request{requestFilePath, responseFilePath}, lighthouse_audit{outputDirPath}, screencast_start{filePath} (solo con
// --experimental-screencast, esposto da altri server chrome-devtools). Il server sostituisce l'estensione (McpContext.ensureExtension):
// .heapsnapshot, .json/.gz, .network-request/.network-response, report.json/report.html nella cartella, .webm/.mp4 — il guard valuta
// anche il file che il server scrive davvero (una trace "session.txt" diventerebbe session.json).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, runHook, runSessionCli, decisionOf, reasonOf } from "../helpers/hook-env.mjs";
import { envWs } from "../helpers/env-fixture.mjs";
import { classify } from "../../hooks/lib/browser-tools.mjs";

const E = (ws) => ({ JVC_WORKSPACE: ws, CLAUDE_PLUGIN_ROOT: ROOT });
const DT = "mcp__plugin_jaggaer-virtual-consultant_chrome-devtools__";
const DT2 = "mcp__plugin_chrome-devtools-mcp_chrome-devtools__";
let seq = 0;
const pre = (ws, tool, tool_input, extra = {}) => runHook("pre-dispatch", { session_id: "sess-1", cwd: ws, hook_event_name: "PreToolUse", tool_name: tool, tool_input, tool_use_id: `toolu_od_${++seq}`, ...extra }, E(ws));
const hso = (r) => r.json?.hookSpecificOutput ?? {};
const sessDir = (ws) => join(ws, "customers/ACME/.sessions/sess-1");
const snapDir = (ws) => join(sessDir(ws), "snapshots");
const outside = (name) => join(mkdtempSync(join(tmpdir(), "agent-tmp-")), name);
const audit = (ws) => {
  const d = join(ws, "customers/ACME/audit");
  return readdirSync(d).flatMap((f) => readFileSync(join(d, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
};
const corrections = (ws) => audit(ws).filter((e) => e.payload?.decision === "correct");

function explore(env = "sandbox") {
  const ws = envWs({ env, scope: "ADM" });
  const tr = join(mkdtempSync(join(tmpdir(), "od-")), "t.jsonl");
  const phrase = env === "preprod" ? "ESPLORA PREPROD" : "ESPLORA SANDBOX";
  writeFileSync(tr, `${JSON.stringify({ type: "user", isSidechain: false, userType: "external", message: { role: "user", content: phrase }, timestamp: new Date().toISOString() })}\n`);
  runHook("approval-capture", { session_id: "sess-1", cwd: ws, hook_event_name: "UserPromptSubmit", prompt: phrase, transcript_path: tr }, E(ws));
  const r = runSessionCli(["use", "mode", "esplorazione", "--session", "sess-1"], { JVC_WORKSPACE: ws });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return { ws, extra: { transcript_path: tr } };
}

// Asserzioni comuni di una correzione: input intero corretto, nessun permissionDecision, nota, evento di audit per campo.
function corrected(ws, r, want) {
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(decisionOf(r), "deny", reasonOf(r));
  assert.equal(hso(r).permissionDecision, undefined, "mai un allow: il permesso dell'utente resta");
  assert.deepEqual(hso(r).updatedInput, want);
  assert.match(hso(r).additionalContext ?? "", /percorso corretto/);
  // punto 7 (11/12/2026): in modalità auto Claude Code può negare la chiamata cambiata; la nota dice di rifarla identica
  assert.match(hso(r).additionalContext ?? "", /modalità auto.*rifalla identica/);
  assert.ok(existsSync(snapDir(ws)), "la cartella snapshots/ esiste per il server (heap snapshot e screencast non la creano)");
}

test("punto 1: take_heapsnapshot fuori dalla sessione ⇒ snapshots/<nome>.heapsnapshot (estensione imposta dal server), nota con il percorso, audit", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const raw = outside("memoria.json");
  const r = pre(ws, `${DT}take_heapsnapshot`, { pageId: 1, filePath: raw });
  const to = join(snapDir(ws), "memoria.heapsnapshot");
  corrected(ws, r, { pageId: 1, filePath: to });
  assert.ok(hso(r).additionalContext.includes(to), hso(r).additionalContext);
  const ev = corrections(ws);
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].payload.field, ev[0].payload.from, ev[0].payload.to], ["filePath", raw, to]);
});

test("punto 1: trace di performance (start e stop) ⇒ .json.gz resta compresso, altrimenti .json; percorso già giusto ⇒ nessuna opinione", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const gz = pre(ws, `${DT}performance_stop_trace`, { pageId: 1, filePath: outside("trace.json.gz") });
  corrected(ws, gz, { pageId: 1, filePath: join(snapDir(ws), "trace.json.gz") });
  const st = pre(ws, `${DT}performance_start_trace`, { pageId: 1, reload: false, autoStop: true, filePath: outside("avvio") });
  corrected(ws, st, { pageId: 1, reload: false, autoStop: true, filePath: join(snapDir(ws), "avvio.json") });
  const ok = pre(ws, `${DT}performance_stop_trace`, { pageId: 1, filePath: join(snapDir(ws), "giusto.json") });
  assert.equal(ok.stdout.trim(), "", ok.stdout);
});

test("punto 1: get_network_request ⇒ ogni corpo fuori dalla sessione riscritto (.network-request / .network-response); quello già giusto resta; un evento di audit per campo", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const r = pre(ws, `${DT}get_network_request`, { pageId: 1, reqid: 7, requestFilePath: outside("req.bin"), responseFilePath: outside("resp.bin") });
  corrected(ws, r, { pageId: 1, reqid: 7, requestFilePath: join(snapDir(ws), "req.network-request"), responseFilePath: join(snapDir(ws), "resp.network-response") });
  assert.equal(corrections(ws).length, 2);
  const keep = join(snapDir(ws), "gia.network-request");
  const one = pre(ws, `${DT}get_network_request`, { pageId: 1, reqid: 8, requestFilePath: keep, responseFilePath: outside("r2") });
  corrected(ws, one, { pageId: 1, reqid: 8, requestFilePath: keep, responseFilePath: join(snapDir(ws), "r2.network-response") });
});

test("punto 1: lighthouse_audit (snapshot) con outputDirPath fuori dalla sessione ⇒ la cartella snapshots/ della sessione", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const r = pre(ws, `${DT}lighthouse_audit`, { pageId: 1, mode: "snapshot", device: "desktop", outputDirPath: mkdtempSync(join(tmpdir(), "lh-")) });
  corrected(ws, r, { pageId: 1, mode: "snapshot", device: "desktop", outputDirPath: snapDir(ws) });
});

test("punto 1: screencast_start (strumento non classificato) — negato fuori dall'esplorazione senza correzione; in esplorazione corretto in snapshots/ (.mp4 se manca l'estensione)", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const no = pre(ws, `${DT2}screencast_start`, { pageId: 1, filePath: outside("video.webm") });
  assert.equal(decisionOf(no), "deny");
  assert.match(reasonOf(no), /non classificati/);
  assert.equal(hso(no).updatedInput, undefined, "deny vince: nessuna correzione");
  const S = explore("sandbox");
  const r = pre(S.ws, `${DT2}screencast_start`, { pageId: 1, filePath: outside("video") }, S.extra);
  corrected(S.ws, r, { pageId: 1, filePath: join(snapDir(S.ws), "video.mp4") });
  const w = pre(S.ws, `${DT2}screencast_start`, { pageId: 1, filePath: outside("clip.WEBM") }, S.extra);
  corrected(S.ws, w, { pageId: 1, filePath: join(snapDir(S.ws), "clip.webm") });
});

test("punto 1: la correzione non allenta — nessun ambiente ⇒ deny senza updatedInput; chiavi fuori dallo schema ⇒ nessuna correzione", () => {
  const ws = envWs({ env: null, scope: "ADM" });
  const r = pre(ws, `${DT}take_heapsnapshot`, { pageId: 1, filePath: outside("h.heapsnapshot") });
  assert.equal(decisionOf(r), "deny");
  assert.equal(hso(r).updatedInput, undefined);
  // esplorazione: lo strumento con una chiave non prevista è consentito come non classificato, ma il file si controlla lo stesso
  const S = explore("sandbox");
  const x = pre(S.ws, `${DT}take_heapsnapshot`, { pageId: 1, filePath: outside("h.heapsnapshot"), extra: true }, S.extra);
  assert.equal(decisionOf(x), "deny", reasonOf(x));
  assert.equal(hso(x).updatedInput, undefined);
  assert.ok(reasonOf(x).includes(snapDir(S.ws)), reasonOf(x));
});

test("punto 1 (sicurezza): il guard valuta il file che il server scrive davvero — una trace «session.txt» o «session» nella sessione scriverebbe session.json ⇒ deny, anche in esplorazione con chiavi in più", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  for (const name of ["session.txt", "session"]) {
    const r = pre(ws, `${DT}performance_stop_trace`, { pageId: 1, filePath: join(sessDir(ws), name) });
    assert.equal(decisionOf(r), "deny", `${name}: ${reasonOf(r)}`);
    assert.match(reasonOf(r), /session\.json/);
    assert.equal(hso(r).updatedInput, undefined);
  }
  // un nome innocuo dopo l'estensione imposta resta consentito (take_screenshot «session.foo» in formato png ⇒ session.png)
  const ok = pre(ws, `${DT}take_screenshot`, { pageId: 1, format: "png", filePath: join(snapDir(ws), "session.foo") });
  assert.equal(ok.stdout.trim(), "", reasonOf(ok));
  const S = explore("sandbox");
  const x = pre(S.ws, `${DT}performance_stop_trace`, { pageId: 1, filePath: join(sessDir(S.ws), "session"), extra: 1 }, S.extra);
  assert.equal(decisionOf(x), "deny", reasonOf(x));
});

test("punto 1: classify — parametri di output anche nelle chiamate non classificate di DevTools e Playwright; writes = i file che il server scrive", () => {
  assert.deepEqual(classify(`${DT}take_heapsnapshot`, { pageId: 1, filePath: "a/x.json" }).writes, ["a/x.heapsnapshot"]);
  assert.deepEqual(classify(`${DT}take_screenshot`, { pageId: 1, format: "webp", filePath: "a/x.png" }).writes, ["a/x.webp"]);
  assert.equal(classify(`${DT}take_snapshot`, { pageId: 1, filePath: "a/x.txt" }).writes, undefined, "stesso file: nessuna voce in writes");
  assert.deepEqual(classify(`${DT}lighthouse_audit`, { pageId: 1, mode: "snapshot", outputDirPath: "out" }).writes, [join("out", "report.json"), join("out", "report.html")]);
  assert.deepEqual(classify(`${DT2}screencast_start`, { pageId: 1, filePath: "v.avi" }).writes, undefined, "estensione non supportata: il server rifiuta, nessun file");
  const other = classify(`${DT}take_heapsnapshot`, { pageId: 1, filePath: "x", extra: 1 });
  assert.equal(other.kind, "other");
  assert.deepEqual(other.outputs, ["x"]);
  assert.deepEqual(classify(`${DT2}screencast_start`, { pageId: 1, filePath: "v.mp4" }).outputs, ["v.mp4"]);
  assert.deepEqual(classify("mcp__plugin_playwright_playwright__browser_pdf_save", { filename: "p.pdf" }).outputs, ["p.pdf"]);
  assert.equal(classify("mcp__claude-in-chrome__gif_creator", { filename: "g.gif" }).outputs, undefined, "il browser di Claude non scrive file su disco con questi parametri");
});
