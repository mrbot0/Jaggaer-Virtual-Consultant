// 10/12/2026 (ciclo 3 di bug fixing, sessione riusata fra clienti): nella stessa sessione AVVA → ENEL → AVVA, tornando su
// AVVA si riprendeva il suo session.json com'era — ambiente ancora `verified: true`, l'URL e la mappa della pagina
// registrati prima (il browser intanto era sul tenant ENEL: guard-environment li legge), la lettura trasversale concessa
// per un dispatch già chiuso, la modalità esplorazione aperta con una frase consumata. Ora il ritorno su un cliente
// azzera lo stato legato al browser e ai dispatch (verifica, URL, mappa, lettura trasversale, esplorazione), lo dice nel
// risultato (`note`, `reset`) e nell'audit; scope, budget, pendenze e ambiente dichiarato restano.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSessionCli } from "../helpers/hook-env.mjs";

const SID = "c3-switch";
const ENVS = (host) => [
  "environments:",
  "  - id: sbx",
  "    type: sandbox",
  `    base_url: "https://${host}/esop/guest/login.do"`,
  `    allowed_hosts: ["${host}"]`,
  "    fingerprint:",
  `      login_url_pattern: '^https://${host.replace(/\./g, "\\.")}/esop/guest/login\\.do'`,
  `      app_url_pattern: '^https://${host.replace(/\./g, "\\.")}/esop/'`,
  "    policy:",
  "      write_data: true",
  "      config_levels: [verde]",
  "      approvals: { config_verde: 1 }",
  "",
].join("\n");

function setup() {
  const ws = realpathSync.native(mkdtempSync(join(tmpdir(), "jvc-c3-switch-")));
  const cli = (...a) => { const r = runSessionCli([...a, "--session", SID, "--json"], { JVC_WORKSPACE: ws }); return { ...r, json: (() => { try { return JSON.parse(r.stdout.trim().split("\n").pop()); } catch { return null; } })() }; };
  for (const [c, host] of [["BETA", "beta-sbx.app.jaggaer.com"], ["ACME", "acme-sbx.app.jaggaer.com"]]) {
    assert.equal(cli("use", "customer", c, "--new").status, 0);
    writeFileSync(join(ws, "customers", c, "config", "environments.yaml"), ENVS(host));
    assert.equal(cli("use", "env", "sbx").status, 0);
  }
  const file = join(ws, "customers/ACME/.sessions", SID, "session.json");
  // stato vivo di ACME come lo lasciano env-check, guard-environment, observe-append, use paths e use mode esplorazione
  const s = JSON.parse(readFileSync(file, "utf8"));
  s.scope = "CAT";
  s.env = { ...s.env, verified: true, verified_at: new Date().toISOString(), signals: { matched: ["login_url", "app_url"], contrary: [] } };
  s.browser = { current_url: "https://acme-sbx.app.jaggaer.com/esop/toolkit/home.do", tab: "1", updated_by: "browser-origin", snapshot: { url: "https://acme-sbx.app.jaggaer.com/esop/toolkit/home.do", refs: { "1_2": null } } };
  s.cross_read = { "weekly-digest": { mode: "read", allowed_paths: ["customers/*/kb/scopes/**"], granted_at: new Date().toISOString(), expires_at: new Date(Date.now() + 3600e3).toISOString(), granted_by: "cli" } };
  s.mode = "esplorazione"; s.mode_approval = "a".repeat(64);
  writeFileSync(file, JSON.stringify(s, null, 2));
  return { ws, cli, file };
}

test("AVVA → ENEL → AVVA nella stessa sessione: il ritorno azzera verifica, URL e mappa del browser, lettura trasversale ed esplorazione; scope e ambiente dichiarato restano", () => {
  const { ws, cli, file } = setup();
  assert.equal(cli("use", "customer", "BETA").status, 0);
  const back = cli("use", "customer", "ACME");
  assert.equal(back.status, 0, back.stdout + back.stderr);
  const s = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(s.env.id, "sbx", "l'ambiente dichiarato resta");
  assert.equal(s.env.verified, false, "la verifica dell'impronta va rifatta");
  assert.equal(s.env.verified_at, null);
  assert.equal(s.browser.current_url, null);
  assert.equal(s.browser.tab, null);
  assert.equal(s.browser.snapshot, undefined, "nessuna mappa di una pagina vista prima del cambio di cliente");
  assert.equal(s.cross_read, undefined, "la lettura trasversale era per un dispatch chiuso");
  assert.equal(s.mode, "nrt");
  assert.equal(s.mode_approval, null);
  assert.equal(s.scope, "CAT");
  assert.deepEqual(back.json.reset.sort(), ["browser", "cross_read", "env_verification", "mode_esplorazione"].sort());
  assert.match(back.json.note, /BETA → ACME/);
  const audit = readFileSync(join(ws, "customers/ACME/audit", `${new Date().toISOString().slice(0, 7)}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const last = audit.filter((e) => e.payload?.action === "use-customer").at(-1);
  assert.deepEqual(last.payload.reset.sort(), back.json.reset.sort());
});

test("riselezionare il cliente già attivo non azzera nulla (idempotente)", () => {
  const { cli, file } = setup();
  const r = cli("use", "customer", "ACME");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const s = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(s.env.verified, true);
  assert.equal(s.mode, "esplorazione");
  assert.ok(s.browser.current_url);
  assert.ok(s.cross_read);
  assert.equal(r.json.reset, undefined);
});
