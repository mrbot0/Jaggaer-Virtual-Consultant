// Contratto non negoziabile della policy (29/10/2026, punto 8: test di contratto separati dai test di comportamento).
// Qualunque rilassamento futuro dei guard passa da hooks/lib/policy-profiles.json, ma questi invarianti non cambiano:
// nessun profilo concede cancellazioni o upload liberi; la produzione non concede nulla; un piano attivo toglie
// l'esplorazione; senza sessione nulla; capacità sconosciute negate; docs/POLICY.md allineato alla fonte.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { POLICY, profileOf, allows, granted } from "../../hooks/lib/policy.mjs";
import { ROOT } from "../helpers/hook-env.mjs";

const caps = Object.keys(POLICY.capabilities);
// 11/12/2026 (punti aperti, punto 8, decisione dell'utente «Sandbox e preprod»): fuori dall'esplorazione gli host non dichiarati
// non si negano in sandbox e pre-produzione VERIFICATE; in produzione sì (un host sbagliato può portare dati reali fuori dal
// tenant). È l'unica capacità condizionata (host_non_dichiarati: il solo host; schemi, credenziali nell'URL, IP letterali e
// host degli altri ambienti del cliente restano negati, navigazione_libera resta della sola esplorazione): le altre restano booleane.
const HOSTS_COND = { ambienti: ["sandbox", "preprod"], verificato: true };
const CONDITIONAL = new Set(["standard.host_non_dichiarati", "piano.host_non_dichiarati"]);

test("ogni profilo dichiara ogni capacità (booleano, o la sola condizione decisa dall'utente) e una descrizione di quando vale", () => {
  for (const [p, def] of Object.entries(POLICY.profiles)) {
    assert.ok(typeof def.quando === "string" && def.quando.length > 10, p);
    for (const c of caps) {
      if (CONDITIONAL.has(`${p}.${c}`)) assert.deepEqual(def[c], HOSTS_COND, `${p}.${c}`);
      else assert.equal(typeof def[c], "boolean", `${p}.${c}`);
    }
  }
});

test("invarianti: nessun profilo concede cancellazioni o upload; la produzione non concede nulla; il piano solo gli host in sandbox e preprod verificate", () => {
  for (const [p, def] of Object.entries(POLICY.profiles)) {
    assert.equal(def.cancellazioni, false, p);
    assert.equal(def.caricamento_file, false, p);
  }
  for (const c of caps) {
    assert.equal(POLICY.profiles.produzione[c], false, `produzione.${c}`);
    if (c === "host_non_dichiarati") assert.deepEqual(POLICY.profiles.piano[c], HOSTS_COND, `piano.${c}`);
    else assert.equal(POLICY.profiles.piano[c], false, `piano.${c}`);
  }
});

test("host non dichiarati (decisione dell'11/12/2026): concessi in standard e piano solo in sandbox e preprod verificate; mai in produzione; forme ignote negate", () => {
  for (const type of ["sandbox", "preprod"]) {
    assert.equal(allows({ mode: "nrt", env: { type, verified: true } }, "host_non_dichiarati"), true, type);
    assert.equal(allows({ mode: "ops", env: { type, verified: true }, active_plan: { plan_id: "P" } }, "host_non_dichiarati"), true, `piano ${type}`);
    assert.equal(allows({ mode: "nrt", env: { type, verified: false } }, "host_non_dichiarati"), false, `${type} non verificato`);
    assert.equal(allows({ mode: "nrt", env: { type, verified: true } }, "host_non_dichiarati", type, { verified: false }), false, "verifica passata dal guard");
  }
  assert.equal(allows({ mode: "nrt", env: { type: "prod", verified: true } }, "host_non_dichiarati"), false);
  assert.equal(allows({ mode: "nrt", env: { type: "prod", verified: true }, active_plan: { plan_id: "P" } }, "host_non_dichiarati"), false);
  assert.equal(allows({ mode: "nrt", env: { type: "dev", verified: true } }, "host_non_dichiarati"), false, "tipo diverso");
  assert.equal(allows({ mode: "nrt", env: null }, "host_non_dichiarati"), false, "ambiente sconosciuto");
  for (const p of ["standard", "piano", "produzione"]) assert.equal(POLICY.profiles[p].navigazione_libera, false, `${p}: la navigazione libera (ogni URL) resta della sola esplorazione`);
  assert.equal(granted({ ambienti: ["sandbox"], verificato: "sì" }, "sandbox", true), false, "verificato non booleano");
  assert.equal(granted({ ambienti: ["sandbox"], altro: 1 }, "sandbox", true), false, "chiave ignota");
  assert.equal(granted("true", "sandbox", true), false);
});

test("profilo: prod vince su tutto; il piano toglie l'esplorazione; esplorazione solo in sandbox o pre-produzione", () => {
  assert.equal(profileOf(null), "senza-sessione");
  assert.equal(profileOf({ mode: "esplorazione", env: { type: "prod" } }), "produzione");
  assert.equal(profileOf({ mode: "esplorazione", env: { type: "preprod" }, active_plan: { plan_id: "P" } }), "piano");
  assert.equal(profileOf({ mode: "esplorazione", env: { type: "preprod" } }), "esplorazione");
  assert.equal(profileOf({ mode: "esplorazione", env: { type: "sandbox" } }), "esplorazione");
  assert.equal(profileOf({ mode: "esplorazione", env: { type: "dev" } }), "standard");
  assert.equal(profileOf({ mode: "nrt", env: { type: "sandbox" } }), "standard");
  assert.equal(allows({ mode: "esplorazione", env: { type: "sandbox" } }, "capacità-inesistente"), false);
  assert.equal(allows(null, "navigazione_libera"), false);
  assert.equal(allows({ mode: "esplorazione", env: { type: "sandbox" } }, "navigazione_libera"), true);
});

test("docs/POLICY.md è generato dalla fonte unica (scripts/admin/policy-doc.mjs --check)", () => {
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/admin/policy-doc.mjs"), "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
