// 11/12/2026 — punti aperti, punto 8: decisione dell'utente («Sandbox e preprod»). Il controllo degli host non dichiarati
// (navigate verso un host fuori da allowed_hosts, pagina corrente su un host fuori lista) non nega più nei profili standard e
// piano quando l'ambiente è di tipo sandbox o preprod con l'impronta verificata (env-check). Resta com'è in produzione — un
// host sbagliato può portare dati reali fuori dal tenant — e con un ambiente non verificato o di tipo diverso. Fonte unica:
// hooks/lib/policy-profiles.json (capacità host_non_dichiarati, condizionata a tipo e verifica dell'ambiente), docs/POLICY.md
// generato. Restano attivi gli altri controlli: URL corrente ignoto, scheda diversa, script nella pagina, cancellazioni; e,
// dell'URL, gli schemi diversi da http/https, le credenziali (userinfo) e gli IP letterali (navigazione_libera, ogni URL,
// resta della sola esplorazione).
import { test } from "node:test";
import assert from "node:assert/strict";
import { decisionOf, reasonOf } from "../helpers/hook-env.mjs";
import { envWs, patchSession, browserCall } from "../helpers/env-fixture.mjs";

const DT = "mcp__chrome-devtools__";
const EVIL = "https://login.altro-idp.example/sso";
const env = (ws, tool, ti) => browserCall("guard-environment", ws, DT + tool, ti);
const silent = (r) => r.status === 0 && r.stdout.trim() === "";

for (const type of ["sandbox", "preprod"]) {
  test(`${type} verificato, profilo standard: navigate verso un host non dichiarato e azioni sulla sua pagina ⇒ il guard degli host non nega`, () => {
    const ws = envWs({ env: type, scope: "ADM" });
    const nav = env(ws, "navigate_page", { type: "url", url: EVIL });
    assert.ok(silent(nav), reasonOf(nav));
    patchSession(ws, (s) => { s.browser = { current_url: EVIL, tab: null }; });
    const read = env(ws, "take_snapshot", {});
    assert.ok(silent(read), reasonOf(read));
    const click = env(ws, "click", { uid: "1_2" });
    assert.doesNotMatch(reasonOf(click) ?? "", /host non dichiarato|fuori dall'ambiente dichiarato/);
  });
}

test("sandbox verificato con un piano attivo (profilo piano): navigate verso un host non dichiarato ⇒ il guard degli host non nega", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM", extra: { active_plan: { plan_id: "PLAN.ACME.UP.0001", file: "customers/ACME/runs/RUN.ACME.20261007.1000.ADM/plan.yaml", step: 1, run: "RUN.ACME.20261007.1000.ADM" } } });
  const nav = env(ws, "navigate_page", { type: "url", url: EVIL });
  assert.ok(silent(nav), reasonOf(nav));
});

test("produzione: il diniego dell'host non dichiarato resta, con il motivo (dati reali fuori dal tenant) e chi decide (l'utente)", () => {
  const ws = envWs({ env: "prod", scope: "ADM" });
  const nav = env(ws, "navigate_page", { type: "url", url: EVIL });
  assert.equal(decisionOf(nav), "deny");
  assert.match(reasonOf(nav), /host non dichiarato: login\.altro-idp\.example/);
  assert.match(reasonOf(nav), /In produzione/);
  assert.match(reasonOf(nav), /dati reali fuori dal tenant/);
  const prod = browserCall("guard-production", ws, DT + "navigate_page", { type: "url", url: EVIL });
  assert.equal(decisionOf(prod), "deny", "anche guard-production");
  patchSession(ws, (s) => { s.browser = { current_url: EVIL, tab: null }; });
  const read = env(ws, "take_snapshot", {});
  assert.equal(decisionOf(read), "deny");
  assert.match(reasonOf(read), /fuori dall'ambiente dichiarato/);
});

test("sandbox e preprod verificate: gli host degli ALTRI ambienti del cliente (la produzione) restano negati, anche come pagina corrente", () => {
  // una sessione di sandbox su una pagina del tenant di produzione sfuggirebbe a guard-production (vale solo con env.type prod)
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const nav = env(ws, "navigate_page", { type: "url", url: "https://acme.jaggaer.com/po" });
  assert.equal(decisionOf(nav), "deny");
  assert.match(reasonOf(nav), /host di un altro ambiente del cliente: acme\.jaggaer\.com \(dichiarato per l'ambiente prod, la sessione è sull'ambiente sandbox\)/);
  assert.match(reasonOf(nav), /use env prod \(la produzione la dichiara l'utente\)/);
  patchSession(ws, (s) => { s.browser = { current_url: "https://acme.jaggaer.com/po", tab: null }; });
  const read = env(ws, "take_snapshot", {});
  assert.equal(decisionOf(read), "deny");
  assert.match(reasonOf(read), /fuori dall'ambiente dichiarato \(host di un altro ambiente del cliente/);
  const pre = envWs({ env: "preprod", scope: "ADM" });
  assert.equal(decisionOf(env(pre, "navigate_page", { type: "url", url: "https://acme-sbx.jaggaer.com/home" })), "deny", "host della sandbox da una sessione di pre-produzione");
  assert.ok(silent(env(pre, "navigate_page", { type: "url", url: "https://sso.acme.it/login" })), "host dichiarato anche per questo ambiente: ammesso");
});

test("sandbox NON verificato: il diniego dell'host non dichiarato resta e il motivo dice anche di verificare l'ambiente", () => {
  const ws = envWs({ env: "sandbox", verified: false, scope: "ADM" });
  const nav = env(ws, "navigate_page", { type: "url", url: EVIL });
  assert.equal(decisionOf(nav), "deny");
  assert.match(reasonOf(nav), /host non dichiarato/);
  assert.match(reasonOf(nav), /env-check/);
});

test("restano gli altri controlli in sandbox verificato: URL corrente ignoto, scheda diversa, script nella pagina; schemi, credenziali nell'URL e IP letterali", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  for (const [url, why] of [["ftp://acme-sbx.jaggaer.com/x", /schema non ammesso/], ["file:///C:/Users/x/.ssh/id_rsa", /schema non ammesso/],
    ["https://user:pw@evil.example.org/", /credenziali/], ["http://169.254.169.254/latest/meta-data", /IP letterale/], ["http://[::1]:8080/", /IP letterale/]]) {
    const r = env(ws, "navigate_page", { type: "url", url });
    assert.equal(decisionOf(r), "deny", url);
    assert.match(reasonOf(r), why, url);
  }
  const unknown = env(ws, "click", { uid: "1_2" });
  assert.equal(decisionOf(unknown), "deny");
  assert.match(reasonOf(unknown), /URL della pagina corrente ignoto/);
  patchSession(ws, (s) => { s.browser = { current_url: EVIL, tab: "1" }; });
  const tab = env(ws, "click", { uid: "1_2", pageId: 2 });
  assert.equal(decisionOf(tab), "deny");
  assert.match(reasonOf(tab), /scheda diversa/);
  const script = env(ws, "evaluate_script", { function: "() => 1" });
  assert.equal(decisionOf(script), "deny");
  assert.match(reasonOf(script), /script nella pagina/);
});
