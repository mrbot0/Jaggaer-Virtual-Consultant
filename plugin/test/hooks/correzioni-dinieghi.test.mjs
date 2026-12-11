// 10/12/2026 — piano velocità e stabilità, punti 2 e 3.
// Punto 2 (correggere invece di negare): nei replay di AVVA/ENEL 1180 dinieghi su 1604 in esplorazione erano take_snapshot e
// screenshot con un filePath fuori dalla cartella della sessione. Documentazione degli hook di Claude Code
// (https://code.claude.com/docs/en/hooks, «PreToolUse decision control»): `updatedInput` sostituisce l'intero input;
// con "allow" approva da sé (salterebbe il permesso dell'utente: mai), senza permissionDecision la chiamata corretta segue il
// flusso normale dei permessi. Il dispatcher riscrive il percorso nella cartella snapshots/ della sessione e lascia
// proseguire SOLO se tutti i guard, valutati sull'input corretto, consentono; mai per allentare una decisione.
// Punto 3 (dinieghi ripetuti): ogni motivo dice cosa fare (comando esatto); il terzo diniego uguale (stesso guard, stessa
// classe di motivo, stesso agente) dice di smettere di riprovare e di riportare il blocco.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, runHook, decisionOf, reasonOf } from "../helpers/hook-env.mjs";
import { envWs, readSession, patchSession } from "../helpers/env-fixture.mjs";

const E = (ws) => ({ JVC_WORKSPACE: ws, CLAUDE_PLUGIN_ROOT: ROOT });
const DT = "mcp__plugin_jaggaer-virtual-consultant_chrome-devtools__";
const PW = "mcp__plugin_jaggaer-virtual-consultant_playwright__browser_";
let seq = 0;
const pre = (ws, tool, tool_input, extra = {}) => runHook("pre-dispatch", { session_id: "sess-1", cwd: ws, hook_event_name: "PreToolUse", tool_name: tool, tool_input, tool_use_id: `toolu_cd_${++seq}`, ...extra }, E(ws));
const hso = (r) => r.json?.hookSpecificOutput ?? {};
const snapDir = (ws) => join(ws, "customers/ACME/.sessions/sess-1/snapshots");
const outside = () => join(mkdtempSync(join(tmpdir(), "agent-tmp-")), "pagina.md");
const audit = (ws) => {
  const d = join(ws, "customers/ACME/audit");
  return readdirSync(d).flatMap((f) => readFileSync(join(d, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
};

// ---- punto 2 ----

test("punto 2: take_snapshot di DevTools con filePath fuori dalla sessione ⇒ percorso riscritto in snapshots/ (.txt), nessun allow, marcatore sul percorso corretto, audit", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const raw = outside();
  const r = pre(ws, `${DT}take_snapshot`, { filePath: raw, verbose: false });
  assert.equal(r.status, 0, r.stderr);
  const fixed = join(snapDir(ws), "pagina.txt");
  assert.notEqual(decisionOf(r), "deny", reasonOf(r));
  assert.equal(hso(r).permissionDecision, undefined, "mai un allow: il permesso dell'utente resta");
  assert.deepEqual(hso(r).updatedInput, { filePath: fixed, verbose: false }, "input intero, campi invariati compresi");
  assert.match(hso(r).additionalContext ?? "", /percorso corretto/);
  assert.ok((hso(r).additionalContext ?? "").includes(fixed));
  const calls = readSession(ws).browser?.snapshot_calls ?? {};
  assert.ok(Object.values(calls).some((c) => c.path === fixed), JSON.stringify(calls));
  const ev = audit(ws).filter((e) => e.payload?.decision === "correct");
  assert.equal(ev.length, 1);
  assert.equal(ev[0].payload.to, fixed);
});

test("punto 2: take_screenshot di DevTools fuori dalla sessione ⇒ stesso nome nella cartella snapshots/; percorso già giusto ⇒ nessuna riscrittura", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const raw = join(mkdtempSync(join(tmpdir(), "agent-tmp-")), "schermata.png");
  const r = pre(ws, `${DT}take_screenshot`, { filePath: raw, format: "png" });
  assert.notEqual(decisionOf(r), "deny", reasonOf(r));
  assert.deepEqual(hso(r).updatedInput, { filePath: join(snapDir(ws), "schermata.png"), format: "png" });
  const ok = pre(ws, `${DT}take_snapshot`, { filePath: join(snapDir(ws), "giusto.txt") });
  assert.equal(ok.stdout.trim(), "", "nessuna opinione, come prima");
});

test("punto 2: la correzione non allenta mai — un altro guard che nega vince; file di stato e caratteri di controllo restano negati", () => {
  // nessun ambiente dichiarato: guard-environment nega il browser anche con il percorso corretto
  const ws = envWs({ env: null, scope: "ADM" });
  const r = pre(ws, `${DT}take_snapshot`, { filePath: outside() });
  assert.equal(decisionOf(r), "deny");
  assert.match(reasonOf(r), /nessun ambiente dichiarato/);
  assert.equal(hso(r).updatedInput, undefined);
  // dentro la cartella della sessione ma su un file di stato: decisione di sicurezza, nessuna correzione
  const ws2 = envWs({ env: "sandbox", scope: "ADM" });
  const st = pre(ws2, `${DT}take_screenshot`, { filePath: join(ws2, "customers/ACME/.sessions/sess-1/session.json") });
  assert.equal(decisionOf(st), "deny");
  assert.equal(hso(st).updatedInput, undefined);
  const cc = pre(ws2, `${DT}take_snapshot`, { filePath: "C:\\tmp\\a\nb.txt" });
  assert.equal(decisionOf(cc), "deny");
  assert.equal(hso(cc).updatedInput, undefined);
});

test("punto 2: dopo la correzione observe-append legge il file corretto, sia che PostToolUse riporti l'input corretto sia quello originale; un file forgiato senza correzione no", () => {
  const url = "https://acme-sbx.jaggaer.com/home";
  const tree = (n) => `uid=1_0 RootWebArea "ACME" url="${url}"\n  uid=1_1 heading "Richieste" level="1"\n  uid=1_2 menuitem "Ordini ${n}"\n`;
  const flow = (ws, n, postInput) => {
    const raw = outside();
    const id = `toolu_cd_${++seq}`;
    const r = runHook("pre-dispatch", { session_id: "sess-1", cwd: ws, hook_event_name: "PreToolUse", tool_name: `${DT}take_snapshot`, tool_input: { filePath: raw }, tool_use_id: id }, E(ws));
    const fixed = hso(r).updatedInput?.filePath;
    assert.ok(fixed, reasonOf(r));
    writeFileSync(fixed, tree(n));   // il server scrive dove dice l'input corretto (crea snapshots/: qui la crea il guard)
    const ti = postInput === "originale" ? { filePath: raw } : { filePath: fixed };
    runHook("post-dispatch", { session_id: "sess-1", cwd: ws, hook_event_name: "PostToolUse", tool_name: `${DT}take_snapshot`, tool_input: ti, tool_use_id: id,
      tool_response: [{ type: "text", text: `# take_snapshot response\nSaved snapshot to ${fixed}.` }] }, E(ws));
    return readSession(ws).browser?.snapshot?.names ?? {};
  };
  for (const postInput of ["corretto", "originale"]) {
    const ws = envWs({ env: "sandbox", scope: "ADM" });
    patchSession(ws, (s) => { s.browser = { current_url: url, tab: null }; });
    assert.equal(flow(ws, 1, postInput)["1_2"], "Ordini 1", `PostToolUse con l'input ${postInput}`);
  }
  // controprova: stesso file nella cartella giusta, ma PostToolUse cita un percorso che nessuna correzione ha riscritto
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  patchSession(ws, (s) => { s.browser = { current_url: url, tab: null }; });
  const id = `toolu_cd_${++seq}`;
  const good = join(snapDir(ws), "giusto.txt");
  runHook("pre-dispatch", { session_id: "sess-1", cwd: ws, hook_event_name: "PreToolUse", tool_name: `${DT}take_snapshot`, tool_input: { filePath: good }, tool_use_id: id }, E(ws));
  writeFileSync(good, tree(2));
  runHook("post-dispatch", { session_id: "sess-1", cwd: ws, hook_event_name: "PostToolUse", tool_name: `${DT}take_snapshot`, tool_input: { filePath: outside() }, tool_use_id: id,
    tool_response: [{ type: "text", text: `# take_snapshot response\nSaved snapshot to ${good}.` }] }, E(ws));
  assert.equal(readSession(ws).browser?.snapshot?.names?.["1_2"], undefined);
});

// 11/12/2026 (punti aperti, punto 2): la chiamata relativa che il motivo suggeriva ("customers/ACME/.sessions/…") con la 0.0.41
// del plugin finiva in <radice>/.playwright-mcp/customers/… (config.js, resolveFile): ora il motivo dice di omettere filename o
// di usare Chrome DevTools nella cartella snapshots/ (test/hooks/playwright-output.test.mjs).
test("punto 2: Playwright del plugin (il server salva solo sotto la sua cartella di output) ⇒ niente riscrittura, il motivo dice cosa fare senza una chiamata Playwright", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const r = pre(ws, `${PW}take_screenshot`, { filename: outside(), type: "png" });
  assert.equal(decisionOf(r), "deny");
  assert.equal(hso(r).updatedInput, undefined);
  assert.match(reasonOf(r), /ometti filename/);
  assert.ok(reasonOf(r).includes(snapDir(ws)), reasonOf(r));
  assert.ok(!reasonOf(r).includes(`${PW}take_screenshot {`), reasonOf(r));
});

// ---- punto 3 ----

test("punto 3: URL ignoto ⇒ il motivo dice la chiamata esatta (navigate della stessa famiglia verso base_url) e non rimanda a workspace-manager", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const r = pre(ws, `${DT}click`, { uid: "1_2" });
  assert.equal(decisionOf(r), "deny");
  assert.ok(reasonOf(r).includes(`${DT}navigate_page {"type":"url","url":"https://acme-sbx.jaggaer.com"}`), reasonOf(r));
  // terzo diniego uguale: smetti di riprovare, riporta il blocco; mai «invochi workspace-manager» per un URL ignoto
  pre(ws, `${DT}click`, { uid: "1_3" });
  const r3 = pre(ws, `${DT}click`, { uid: "1_4" });
  assert.match(reasonOf(r3), /\(negato 3 volte: smetti di riprovare[^)]*\)$/);
  assert.doesNotMatch(reasonOf(r3), /workspace-manager/);
});

// 11/12/2026 (punti aperti, punto 8, decisione dell'utente): in sandbox e pre-produzione VERIFICATE gli host non dichiarati non
// si negano più; il diniego (e il suo motivo) restano con un ambiente non verificato e in produzione ⇒ sandbox non verificata.
test("punto 3: host non dichiarato ⇒ il motivo dice come aggiungerlo (allowed_hosts dell'ambiente in environments.yaml, workspace-manager), non «fuori sessione»", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM", verified: false });
  const r = pre(ws, `${DT}navigate_page`, { type: "url", url: "https://login.example.org/sso" });
  assert.equal(decisionOf(r), "deny");
  assert.match(reasonOf(r), /aggiungi "login\.example\.org" ad allowed_hosts dell'ambiente sandbox in customers\/ACME\/config\/environments\.yaml/);
  assert.match(reasonOf(r), /workspace-manager/);
  assert.match(reasonOf(r), /oppure verifica l'ambiente con env-check/);
  assert.doesNotMatch(reasonOf(r), /fuori sessione/);
});

test("punto 3: ambiente non verificato e nessun ambiente ⇒ comandi esatti (env-check con le opzioni, /use env con gli id dichiarati)", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM", verified: false });
  const r = pre(ws, `${DT}click`, { uid: "1_2" });
  assert.equal(decisionOf(r), "deny");
  assert.match(reasonOf(r), /scripts\/chrome\/env-check\.mjs" --env sandbox --snapshot <file> --write-session --session sess-1 --json/);
  const ws2 = envWs({ env: null, scope: "ADM" });
  const r2 = pre(ws2, `${DT}take_snapshot`, {});
  assert.match(reasonOf(r2), /\/jaggaer-virtual-consultant:use env <id> \(ambienti dichiarati: sandbox, preprod, prod\)/);
});

test("punto 3: contatore di sessione (stesso guard, stessa classe di motivo) — dal terzo diniego uguale: smetti di riprovare e riporta il blocco (sub-agente al manager, sessione principale all'utente)", () => {
  // 11/12/2026 (punto 8): host non dichiarati negati solo con un ambiente non verificato (o in produzione)
  const ws = envWs({ env: "sandbox", scope: "ADM", verified: false });
  const sub = (id) => ({ agent_id: id, agent_type: "jaggaer-virtual-consultant:scope-expert" });
  const nav = (extra, path) => pre(ws, `${DT}navigate_page`, { type: "url", url: `https://evil.example.org/${path}` }, extra);
  assert.doesNotMatch(reasonOf(nav(sub("a1"), "x")), /negato \d+ volte/);
  assert.doesNotMatch(reasonOf(nav(sub("a2"), "y")), /negato \d+ volte/);
  const third = reasonOf(nav(sub("a1"), "z"));
  assert.match(third, /\(negato 3 volte: smetti di riprovare la stessa chiamata e riporta il blocco al manager nel rapporto; il manager invochi workspace-manager\)$/);
  assert.match(reasonOf(nav({}, "m")), /\(negato 4 volte: smetti di riprovare la stessa chiamata e riferisci il blocco all'utente; il manager invochi workspace-manager\)$/);
  // famiglia generica: il consiglio non si ripete
  const ws2 = envWs({ env: "sandbox", scope: "ADM" });
  const cl = () => pre(ws2, `${DT}click`, { uid: "1_9" }, sub("a1"));
  cl(); cl();
  assert.match(reasonOf(cl()), /\(negato 3 volte: smetti di riprovare la stessa chiamata e riporta il blocco al manager nel rapporto\)$/);
});

test("punto 3: modalità esplorazione non confermata ⇒ il motivo dice la frase esatta e il comando", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  patchSession(ws, (s) => { s.mode = "esplorazione"; });
  const tr = join(mkdtempSync(join(tmpdir(), "tr-")), "t.jsonl");
  writeFileSync(tr, "");
  const r = pre(ws, `${DT}click`, { uid: "1_2" }, { transcript_path: tr });
  assert.equal(decisionOf(r), "deny");
  assert.match(reasonOf(r), /`ESPLORA SANDBOX`/);
  assert.match(reasonOf(r), /\/jaggaer-virtual-consultant:use mode esplorazione/);
});
