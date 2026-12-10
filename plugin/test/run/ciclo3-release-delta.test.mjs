// 10/12/2026 (ciclo 3 di bug fixing, NRT): `/nrt plan <release>` e `select-suite --suite delta --release <R>` leggono
// customers/<C>/releases/<R>/delta.yaml e failure-triage incrocia il delta della release, ma nessuno script lo generava
// (lo si scriveva a mano). release-delta.mjs lo scrive dai codici cambiati dichiarati (--changed, --changed-file),
// unendo senza doppioni a quello esistente; codici di forma non valida scartati e codici non trovati nel kb conservati,
// entrambi tracciati (la generazione prosegue). select-suite copia il delta nel dossier del run (runs/<RUN>/delta.yaml),
// l'unico posto che failure-triage può leggere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import YAML from "yaml";
import { kbWs, writeCase, writeItem, nrtCase } from "../helpers/wp09b-items.mjs";
import { ROOT, cleanEnv } from "../helpers/hook-env.mjs";

const cli = (ws, rel, args) => {
  const r = spawnSync(process.execPath, [join(ROOT, rel), ...args, "--customer", "ACME", "--workspace", ws, "--json"], { encoding: "utf8", env: cleanEnv({ JVC_WORKSPACE: ws }), timeout: 60000 });
  let json = null; try { json = JSON.parse(r.stdout.trim().split("\n").pop()); } catch { json = null; }
  return { ...r, json };
};
const DELTA = "scripts/run/release-delta.mjs";

function ws() {
  const w = kbWs();
  writeItem(w, { id: "C.ACME.P2P.FLW.0001", type: "FLW", title: "Flusso RdA", summary: "s", facets: {}, sources: [{ doc: "x" }] });
  writeCase(w, nrtCase("NRT.ACME.P2P.NEG.0001", { state: "promoted" }));
  return w;
}

test("release-delta: scrive releases/<R>/delta.yaml dai codici cambiati; codice di forma non valida scartato e codice non trovato conservato, entrambi tracciati", () => {
  const w = ws();
  const r = cli(w, DELTA, ["--release", "2026.12", "--changed", "C.ACME.P2P.FLW.0001,C.ACME.P2P.SEL.0099,non-un-codice"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const f = join(w, "customers/ACME/releases/2026.12/delta.yaml");
  assert.ok(existsSync(f));
  const d = YAML.parse(readFileSync(f, "utf8"));
  assert.equal(d.release, "2026.12");
  assert.deepEqual(d.changed, ["C.ACME.P2P.FLW.0001", "C.ACME.P2P.SEL.0099"]);
  assert.deepEqual(r.json.rejected, ["non-un-codice"]);
  assert.deepEqual(r.json.unknown, ["C.ACME.P2P.SEL.0099"]);
  assert.ok(r.json.warnings.length >= 2);
});

test("release-delta rieseguito: unione senza doppioni (anche da --changed-file con changed: [...])", () => {
  const w = ws();
  assert.equal(cli(w, DELTA, ["--release", "2026.12", "--changed", "C.ACME.P2P.FLW.0001"]).status, 0);
  writeFileSync(join(w, "customers/ACME/changed.yaml"), YAML.stringify({ changed: ["C.ACME.P2P.FLW.0001", "C.ACME.P2P.FLW.0002"] }));
  const r = cli(w, DELTA, ["--release", "2026.12", "--changed-file", join(w, "customers/ACME/changed.yaml")]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(YAML.parse(readFileSync(join(w, "customers/ACME/releases/2026.12/delta.yaml"), "utf8")).changed, ["C.ACME.P2P.FLW.0001", "C.ACME.P2P.FLW.0002"]);
  assert.deepEqual(r.json.added, ["C.ACME.P2P.FLW.0002"]);
});

test("release-delta: release con separatori di percorso o senza nessun codice valido ⇒ exit 1, nulla scritto", () => {
  const w = ws();
  assert.equal(cli(w, DELTA, ["--release", "../evil", "--changed", "C.ACME.P2P.FLW.0001"]).status, 1);
  assert.equal(cli(w, DELTA, ["--release", "2026.12", "--changed", "niente,di,valido"]).status, 1);
  assert.ok(!existsSync(join(w, "customers/ACME/releases")));
});

test("select-suite --suite delta --release <R>: con il delta generato seleziona i casi toccati e lo copia nel dossier del run per failure-triage", () => {
  const w = ws();
  assert.equal(cli(w, DELTA, ["--release", "2026.12", "--changed", "C.ACME.P2P.FLW.0001"]).status, 0);
  const s = cli(w, "scripts/run/select-suite.mjs", ["--suite", "delta", "--scope", "P2P", "--release", "2026.12", "--at", "2026-12-10T09:00:00Z"]);
  assert.equal(s.status, 0, s.stdout + s.stderr);
  assert.deepEqual(s.json.manifest.cases.map((c) => c.id), ["NRT.ACME.P2P.NEG.0001"]);
  const run = s.json.manifest.run;
  assert.equal(s.json.manifest.delta, `runs/${run}/delta.yaml`);
  assert.deepEqual(YAML.parse(readFileSync(join(w, "customers/ACME/runs", run, "delta.yaml"), "utf8")).changed, ["C.ACME.P2P.FLW.0001"]);
});

test("select-suite --release con separatori di percorso ⇒ exit 1 (prima leggeva un delta.yaml fuori da releases/)", () => {
  const w = ws();
  // un delta.yaml «piantato» fuori da releases/ (customers/ACME/config/): con --release ../config veniva letto
  writeFileSync(join(w, "customers/ACME/config/delta.yaml"), YAML.stringify({ changed: ["C.ACME.P2P.FLW.0001"] }));
  const s = cli(w, "scripts/run/select-suite.mjs", ["--suite", "delta", "--scope", "P2P", "--release", "../config", "--dry-run"]);
  assert.equal(s.status, 1, s.stdout + s.stderr);
  assert.match(s.json.error, /release non valida/);
});
