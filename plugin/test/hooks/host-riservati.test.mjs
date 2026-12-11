// 11/12/2026 — correzioni della revisione di sicurezza al punto 8 (host non dichiarati non negati in sandbox e pre-produzione
// verificate, profili standard e piano). La decisione dell'utente resta; le eccezioni impediscono di arrivare alla produzione
// e ad altri tenant:
//  1. [ALTA] host riservati da un'istantanea presa a /use env (session.env.reserved, in session.json protetto dai guard),
//     unita al file vivo: togliere una voce di environments.yaml non libera i suoi host; voce di produzione cambiata o tolta,
//     istantanea assente o file illeggibile ⇒ l'eccezione è sospesa e il diniego dell'host non dichiarato torna attivo;
//  2. [ALTA] riservati anche gli host degli environments.yaml degli altri clienti del workspace; un host non dichiarato con
//     lo stesso dominio registrabile di un host dell'ambiente corrente (es. un altro *.jaggaer.com) resta negato;
//  3. [MEDIA] rete locale (localhost, *.localhost, nomi senza punto, .local, .internal, .lan, .corp, home.arpa), IP letterali
//     (anche privati, loopback, link-local, v4 e v6, in ogni forma) e porte non predefinite restano negati;
//  4. [MEDIA] un host dichiarato con un'altra porta resta negato: l'eccezione vale solo per host del tutto assenti da
//     allowed_hosts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { mkWs, seedSession, decisionOf, reasonOf, cleanEnv, SESSION_CLI } from "../helpers/hook-env.mjs";
import { envWs, patchSession, readSession, browserCall } from "../helpers/env-fixture.mjs";
import { registrableDomain, isLocalName } from "../../hooks/lib/reserved-hosts.mjs";
import { denyFamily } from "../../hooks/lib/deny-hints.mjs";

const DT = "mcp__chrome-devtools__";
const EVIL = "https://login.altro-idp.example/sso";
const nav = (ws, url) => browserCall("guard-environment", ws, `${DT}navigate_page`, { type: "url", url });
const silent = (r) => r.status === 0 && r.stdout.trim() === "";
const denied = (r) => decisionOf(r) === "deny";

// environments.yaml con host di domini diversi per ambiente (il dominio dell'ambiente corrente non copre gli altri)
const ENVS = `environments:
  - id: sbx
    type: sandbox
    base_url: "https://acme-sbx.jaggaer.com"
    allowed_hosts: ["acme-sbx.jaggaer.com"]
    fingerprint: { title_pattern: "^ACME SBX", tenant_id: { value: "acme-sbx" } }
    policy: { write_data: true, config_levels: [verde], approvals: { config_verde: 1 } }
  - id: pre
    type: preprod
    base_url: "https://acme-pre.jaggaer.com"
    allowed_hosts: ["acme-pre.jaggaer.com", "idp-pre.acme-login.net"]
    fingerprint: { title_pattern: "^ACME PRE", tenant_id: { value: "acme-pre" } }
    policy: { write_data: true, config_levels: [verde], approvals: { config_verde: 1 } }
  - id: prd
    type: prod
    base_url: "https://acme.jaggaer.com"
    allowed_hosts: ["acme.jaggaer.com", "idp.acme-login.net"]
    fingerprint: { title_pattern: "^ACME$", tenant_id: { value: "acme" }, absence_required: ["SANDBOX"] }
    policy: { write_data: false, config_levels: [verde], approvals: { config_verde: 3 }, second_approver_required: true }
`;
const envFile = (ws, c = "ACME") => join(ws, "customers", c, "config", "environments.yaml");
// workspace con `use env sbx` VERO (session.mjs) e verifica come env-check
function useEnvWs(text = ENVS) {
  const ws = mkWs();
  mkdirSync(join(ws, "customers/ACME/config"), { recursive: true });
  writeFileSync(envFile(ws), text);
  seedSession(ws, { scope: "ADM" });
  const r = spawnSync(process.execPath, [SESSION_CLI, "use", "env", "sbx", "--session", "sess-1"], { env: cleanEnv({ JVC_WORKSPACE: ws }), encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  patchSession(ws, (s) => { s.env.verified = true; s.env.verified_at = new Date().toISOString(); });
  return ws;
}

test("1: /use env salva in session.json l'istantanea degli host riservati (altre voci, produzione per prima) e l'impronta delle voci di produzione", () => {
  const ws = useEnvWs();
  const r = readSession(ws).env.reserved;
  assert.ok(r && Array.isArray(r.hosts) && Array.isArray(r.prod), JSON.stringify(r));
  assert.deepEqual(r.hosts.map((h) => h.host), ["acme.jaggaer.com", "idp.acme-login.net", "acme-pre.jaggaer.com", "idp-pre.acme-login.net"]);
  assert.deepEqual(r.hosts.map((h) => h.env), ["prd", "prd", "pre", "pre"]);
  assert.equal(r.prod.length, 1); assert.equal(r.prod[0].id, "prd"); assert.match(r.prod[0].sha256, /^[0-9a-f]{64}$/);
  // controprova: con il file intatto un host di un altro dominio passa, quello della produzione no
  assert.ok(silent(nav(ws, EVIL)), reasonOf(nav(ws, EVIL)));
  const p = nav(ws, "https://idp.acme-login.net/login");
  assert.ok(denied(p)); assert.match(reasonOf(p), /host di un altro ambiente del cliente: idp\.acme-login\.net/);
});

test("1: togliere la voce di produzione da environments.yaml non libera i suoi host e sospende l'eccezione (fail-closed)", () => {
  const ws = useEnvWs();
  writeFileSync(envFile(ws), ENVS.slice(0, ENVS.indexOf("  - id: prd")));
  const p = nav(ws, "https://idp.acme-login.net/login");
  assert.ok(denied(p), "l'host della produzione tolta resta negato");
  const e = nav(ws, EVIL);
  assert.ok(denied(e), "eccezione sospesa: anche un host qualunque torna negato");
  assert.match(reasonOf(e), /host non dichiarato/);
  assert.match(reasonOf(e), /voce di produzione prd di environments\.yaml è cambiata o manca/);
});

test("1: voce di produzione modificata (host tolto) ⇒ eccezione sospesa", () => {
  const ws = useEnvWs();
  writeFileSync(envFile(ws), ENVS.replace(`["acme.jaggaer.com", "idp.acme-login.net"]`, `["acme.jaggaer.com"]`));
  assert.ok(denied(nav(ws, "https://idp.acme-login.net/login")));
  assert.ok(denied(nav(ws, EVIL)));
});

test("1: togliere una voce non di produzione non libera i suoi host (istantanea ∪ file vivo)", () => {
  const ws = useEnvWs();
  writeFileSync(envFile(ws), ENVS.replace(/ {2}- id: pre[\s\S]*?(?= {2}- id: prd)/, ""));
  const r = nav(ws, "https://idp-pre.acme-login.net/x");
  assert.ok(denied(r), reasonOf(r));
  assert.match(reasonOf(r), /host di un altro ambiente del cliente: idp-pre\.acme-login\.net/);
  assert.ok(silent(nav(ws, EVIL)), "la produzione è intatta: l'eccezione resta");
});

test("1: environments.yaml illeggibile o istantanea assente (ambiente dichiarato prima della correzione) ⇒ diniego come prima", () => {
  const ws = useEnvWs();
  writeFileSync(envFile(ws), "environments: [ :::");
  assert.ok(denied(nav(ws, EVIL)));
  const old = envWs({ env: "sandbox", scope: "ADM" });
  patchSession(old, (s) => { delete s.env.reserved; });
  const r = nav(old, EVIL);
  assert.ok(denied(r));
  assert.match(reasonOf(r), /istantanea degli host riservati.*riesegui \/jaggaer-virtual-consultant:use env sandbox/);
});

test("2: gli host degli environments.yaml degli altri clienti del workspace sono riservati; file di un altro cliente illeggibile ⇒ sospesa", () => {
  const ws = useEnvWs();
  mkdirSync(join(ws, "customers/BETA/config"), { recursive: true });
  writeFileSync(envFile(ws, "BETA"), `environments:\n  - id: prod\n    type: prod\n    base_url: "https://erp.beta-group.org"\n    allowed_hosts: ["erp.beta-group.org", "sso.beta-idp.com:8443"]\n`);
  for (const url of ["https://erp.beta-group.org/po", "https://sso.beta-idp.com/login"]) {
    const r = nav(ws, url);
    assert.ok(denied(r), url);
    assert.match(reasonOf(r), /dichiarato per un altro cliente del workspace/);
    assert.doesNotMatch(reasonOf(r), /BETA/, "il motivo non nomina l'altro cliente");
    assert.equal(denyFamily(reasonOf(r)), "utente", "non si ripara aggiungendolo ad allowed_hosts");
  }
  assert.ok(silent(nav(ws, EVIL)));
  writeFileSync(envFile(ws, "BETA"), "environments: [ :::");
  assert.ok(denied(nav(ws, EVIL)), "file di un altro cliente non leggibile ⇒ eccezione sospesa");
});

test("2: host non dichiarato con lo stesso dominio registrabile di un host dell'ambiente (altro tenant probabile) ⇒ negato, il motivo dice come dichiararlo", () => {
  const ws = useEnvWs();
  for (const url of ["https://beta.jaggaer.com/home", "https://www.jaggaer.com/", "https://jaggaer.com/"]) {
    const r = nav(ws, url);
    assert.ok(denied(r), url);
    assert.match(reasonOf(r), /stesso dominio dell'ambiente \(jaggaer\.com\)/);
    assert.match(reasonOf(r), /allowed_hosts/);
  }
  // fixture di §51.1: la sandbox ha anche sso-test.acme.it ⇒ *.acme.it fuori lista negati
  const fx = envWs({ env: "sandbox", scope: "ADM" });
  assert.ok(denied(nav(fx, "https://portale.acme.it/")));
  assert.ok(silent(nav(fx, EVIL)), reasonOf(nav(fx, EVIL)));
});

test("2: dominio registrabile (ultime due etichette, tre per i suffissi a due livelli comuni) e nomi di rete locale", () => {
  assert.equal(registrableDomain("acme-sbx.jaggaer.com"), "jaggaer.com");
  assert.equal(registrableDomain("jaggaer.com"), "jaggaer.com");
  assert.equal(registrableDomain("a.b.example.co.uk"), "example.co.uk");
  assert.equal(registrableDomain("portal.fornitore.com.br"), "fornitore.com.br");
  assert.equal(registrableDomain("x.y.z.com.au"), "z.com.au");
  assert.equal(registrableDomain("localhost"), "localhost");
  for (const h of ["localhost", "app.localhost", "intranet", "nas.local", "svc.internal", "router.lan", "wiki.corp", "printer.home.arpa"]) assert.ok(isLocalName(h), h);
  for (const h of ["login.altro-idp.example", "acme.jaggaer.com", "localhost.example.com"]) assert.ok(!isLocalName(h), h);
});

test("3: rete locale, IP letterali privati/loopback/link-local (v4 e v6, ogni forma) e porte non predefinite restano negati in sandbox verificata", () => {
  const ws = useEnvWs();
  for (const url of ["http://localhost:3000/", "http://localhost/", "https://app.localhost/", "http://intranet/", "https://nas.local/", "https://svc.internal/x",
    "https://router.lan/", "https://wiki.corp/", "http://10.0.0.1/", "http://192.168.1.10/", "http://172.16.0.1/", "http://127.0.0.1/", "http://169.254.169.254/latest/meta-data/",
    "http://2130706433/", "http://0x7f.0.0.1/", "http://[::1]/", "http://[fe80::1]/", "http://[fd12:3456::1]/", "http://[::ffff:127.0.0.1]/",
    "https://login.altro-idp.example:8443/sso", "http://login.altro-idp.example:8080/"]) {
    const r = nav(ws, url);
    assert.ok(denied(r), `${url}: ${reasonOf(r)}`);
  }
  assert.match(reasonOf(nav(ws, "https://nas.local/")), /rete locale/);
  assert.match(reasonOf(nav(ws, "https://login.altro-idp.example:8443/sso")), /porta non predefinita/);
  // le porte predefinite scritte per esteso non contano (WHATWG URL le toglie)
  assert.ok(silent(nav(ws, "https://login.altro-idp.example:443/sso")));
  // anche la pagina corrente su un host di rete locale blocca le azioni
  patchSession(ws, (s) => { s.browser = { current_url: "https://nas.local/admin", tab: null }; });
  assert.ok(denied(browserCall("guard-environment", ws, `${DT}click`, { uid: "1_2" })));
});

test("4: host dichiarato con un'altra porta ⇒ negato come prima (l'eccezione vale solo per host assenti da allowed_hosts)", () => {
  const ws = useEnvWs();
  const r = nav(ws, "https://acme-sbx.jaggaer.com:8443/home");
  assert.ok(denied(r), reasonOf(r));
  assert.match(reasonOf(r), /porta non dichiarata: acme-sbx\.jaggaer\.com:8443/);
  assert.ok(silent(nav(ws, "https://acme-sbx.jaggaer.com/home")));
});

test("la sessione di produzione e quella non verificata restano come prima (nessuna istantanea consultata)", () => {
  const prod = envWs({ env: "prod", scope: "ADM" });
  assert.ok(denied(nav(prod, EVIL)));
  const unv = useEnvWs();
  patchSession(unv, (s) => { s.env.verified = false; s.env.verified_at = null; });
  assert.ok(denied(nav(unv, EVIL)));
  assert.equal(JSON.parse(readFileSync(join(unv, "customers/ACME/.sessions/sess-1/session.json"), "utf8")).env.reserved.prod[0].id, "prd");
});
