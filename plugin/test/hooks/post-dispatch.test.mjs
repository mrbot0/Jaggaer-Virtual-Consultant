// 10/12/2026 (punto 1 del piano velocità e stabilità): un solo processo PostToolUse. hooks.json registra solo post-dispatch,
// che esegue le parti della tabella hooks/lib/post-dispatch-table.json (audit-append, browser-origin, observe-append,
// alm-record) con gli stessi matcher e lo stesso ordine dei gruppi di prima. Test di equivalenza: stessa sequenza di eventi
// eseguita con gli script singoli (ordine della tabella) e con post-dispatch su due workspace gemelli ⇒ stesse uscite e
// stesso stato (audit, session.json, OBS, alm.created). Isolamento: una parte che lancia non ferma le altre.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ROOT, runHook } from "../helpers/hook-env.mjs";
import { envWs, readSession, navResponse } from "../helpers/env-fixture.mjs";
import { partsFor, postDispatch, mergeOutputs, partWarning } from "../../hooks/lib/post-dispatch.mjs";

const E = (ws) => ({ JVC_WORKSPACE: ws, CLAUDE_PLUGIN_ROOT: ROOT });
const DT = "mcp__plugin_jaggaer-virtual-consultant_chrome-devtools__";
const ALM = "mcp__plugin_jaggaer-virtual-consultant_alm__";

test("hooks.json: in PostToolUse un solo hook, post-dispatch su ogni strumento, 60 s (il tempo di observe-append)", () => {
  const h = JSON.parse(readFileSync(join(ROOT, "hooks/hooks.json"), "utf8"));
  assert.equal(h.hooks.PostToolUse.length, 1);
  assert.equal(h.hooks.PostToolUse[0].matcher, ".*");
  assert.deepEqual(h.hooks.PostToolUse[0].hooks.map((x) => [/scripts\/([a-z-]+)\.mjs/.exec(x.command)[1], x.timeout]), [["post-dispatch", 60]]);
});

test("partsFor: le parti dei matcher di prima, nell'ordine dei gruppi, senza doppioni", () => {
  assert.deepEqual(partsFor("Bash"), ["audit-append"]);
  assert.deepEqual(partsFor("Read"), ["audit-append"]);
  assert.deepEqual(partsFor(`${DT}click`), ["audit-append", "browser-origin", "observe-append"]);
  assert.deepEqual(partsFor("mcp__plugin_playwright_playwright__browser_snapshot"), ["audit-append", "browser-origin", "observe-append"]);
  assert.deepEqual(partsFor(`${ALM}alm_create_defect`), ["audit-append", "alm-record"]);
  assert.deepEqual(partsFor("mcp__claude_ai_Atlassian__createJiraIssue"), ["audit-append", "alm-record"]);
});

// stato confrontabile di un workspace (senza ore, hash e identificativi casuali)
function stateOf(ws) {
  const s = readSession(ws);
  const auditDir = join(ws, "customers/ACME/audit");
  const audit = existsSync(auditDir) ? readdirSync(auditDir).flatMap((f) => readFileSync(join(auditDir, f), "utf8").trim().split("\n").filter(Boolean))
    .map((l) => JSON.parse(l)).map((e) => [e.kind, e.actor, e.payload.tool, e.payload.input_summary, e.payload.ok]) : [];
  const obsDir = join(ws, "customers/ACME/observations");
  return {
    audit,
    browser: { url: s.browser?.current_url ?? null, tab: s.browser?.tab ?? null, names: s.browser?.snapshot?.names ?? null, refs: Object.keys(s.browser?.snapshot?.refs ?? {}).sort() },
    alm: (s.alm?.created ?? []).map((x) => [x.key, x.kind, x.tool]),
    obs: existsSync(obsDir) ? readdirSync(obsDir).sort() : [],
  };
}
const norm = (out) => JSON.parse(JSON.stringify(out ?? null).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<ts>"));

test("equivalenza: post-dispatch = script singoli nell'ordine della tabella (uscite e stato)", () => {
  const a = envWs({ env: "sandbox", scope: "ADM" });
  const b = envWs({ env: "sandbox", scope: "ADM" });
  const snap = `# take_snapshot response\n## Latest page snapshot\nuid=1_0 RootWebArea "ACME SBX" url="https://acme-sbx.jaggaer.com/home"\n  uid=1_1 button "Salva"\n  uid=1_2 link "Elenco"\n`;
  const events = [
    [`${DT}navigate_page`, { type: "url", url: "https://acme-sbx.jaggaer.com/home" }, navResponse(`${DT}navigate_page`, "https://acme-sbx.jaggaer.com/home")],
    [`${DT}take_snapshot`, {}, [{ type: "text", text: snap }]],
    [`${DT}click`, { uid: "1_2" }, [{ type: "text", text: `# click response\nSuccessfully clicked on the element\n${snap.replace("# take_snapshot response\n", "")}` }]],
    [`${ALM}alm_create_defect`, { summary: "x" }, [{ type: "text", text: "{\"key\":\"ACME-12\"}" }]],
    ["Bash", { command: "ls" }, { stdout: "a", stderr: "", interrupted: false }],
    [`${DT}select_page`, { pageId: 2 }, [{ type: "text", text: "# select_page response\n## Pages\n0: about:blank\n2: https://acme-sbx.jaggaer.com/x [selected]" }]],
  ];
  let n = 0;
  for (const [tool, tool_input, tool_response] of events) {
    const input = (ws) => ({ session_id: "sess-1", cwd: ws, hook_event_name: "PostToolUse", tool_name: tool, tool_input, tool_response, tool_use_id: `toolu_pd_${++n}` });
    const ia = input(a);
    const singles = partsFor(tool).map((p) => runHook(p, ia, E(a)));
    for (const r of singles) assert.equal(r.status, 0, r.stderr);
    const expected = mergeOutputs(singles.map((r) => r.json));
    const ib = { ...ia, cwd: b };
    const got = runHook("post-dispatch", ib, E(b));
    assert.equal(got.status, 0, got.stderr);
    assert.deepEqual(norm(got.json), norm(expected), tool);
    assert.deepEqual(stateOf(b), stateOf(a), `stato dopo ${tool}`);
  }
  // controprova: lo stato è davvero cambiato (URL della pagina selezionata osservato, defect registrato, OBS scritte, audit)
  const s = stateOf(b);
  assert.equal(s.browser.url, "https://acme-sbx.jaggaer.com/x");
  assert.deepEqual(s.alm.map((x) => x[0]), ["ACME-12"]);
  assert.ok(s.obs.length >= 3, JSON.stringify(s.obs));
  assert.equal(s.audit.length, events.length);
});

test("isolamento: una parte che lancia dà il suo avviso (testo di runHook) e le parti successive girano", async () => {
  const ran = [];
  const parts = {
    "audit-append": async () => { ran.push("audit-append"); throw new Error("disco pieno"); },
    "browser-origin": async () => { ran.push("browser-origin"); return null; },
    "observe-append": async () => { ran.push("observe-append"); return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "OBS L.ACME.ADM.OBS.0001", updatedMCPToolOutput: [{ type: "text", text: "d" }] }, systemMessage: "[jvc:observe-append] avviso: OBS incompleta" }; },
  };
  const err = [];
  const out = await postDispatch({ tool_name: `${DT}click` }, {}, { parts, stderr: (t) => err.push(t) });
  assert.deepEqual(ran, ["audit-append", "browser-origin", "observe-append"]);
  assert.deepEqual(err, ["[jvc:audit-append] avviso: disco pieno\n"]);
  assert.deepEqual(out, {
    hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: [{ type: "text", text: "d" }], additionalContext: "OBS L.ACME.ADM.OBS.0001" },
    systemMessage: "[jvc:audit-append] avviso: hook non riuscito (disco pieno); si prosegue.\n[jvc:observe-append] avviso: OBS incompleta",
  });
  assert.deepEqual(partWarning("x", new Error("y")).out, { systemMessage: "[jvc:x] avviso: hook non riuscito (y); si prosegue." });
  assert.equal(await postDispatch({ tool_name: "Read" }, {}, { parts: { "audit-append": async () => null } }), null);
});

test("isolamento in un processo vero: audit illeggibile ⇒ avviso di audit-append, ma browser-origin registra l'URL e observe-append scrive l'OBS", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  // il mese corrente dell'audit è una cartella: appendAudit fallisce
  const ym = new Date().toISOString().slice(0, 7);
  mkdirSync(join(ws, "customers/ACME/audit", `${ym}.jsonl`), { recursive: true });
  const url = "https://acme-sbx.jaggaer.com/home";
  const r = runHook("post-dispatch", { session_id: "sess-1", cwd: ws, hook_event_name: "PostToolUse", tool_name: `${DT}navigate_page`, tool_input: { type: "url", url },
    tool_response: navResponse(`${DT}navigate_page`, url), tool_use_id: "toolu_pd_iso" }, E(ws));
  assert.equal(r.status, 0);
  assert.match(r.json?.systemMessage ?? "", /\[jvc:audit-append\] avviso: hook non riuscito/);
  assert.equal(readSession(ws).browser?.current_url, url);
  assert.ok(readdirSync(join(ws, "customers/ACME/observations")).length >= 1);
  assert.match(r.json?.hookSpecificOutput?.additionalContext ?? "", /OBS /);
});
