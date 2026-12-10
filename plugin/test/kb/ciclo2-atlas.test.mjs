// 10/12/2026 (ciclo 2 di bug fixing, area esplorazione): atlas-build su una sessione riusata da un cliente all'altro (AVVA →
// ENEL nella sessione reale dd99617c): il puntatore della sessione indica ormai il secondo cliente e `atlas-build --session
// <sid> --customer AVVA` (health-keeper, auto-build di fine compito) usciva con 3 «cliente diverso dalla sessione», anche se
// il registro dell'esplorazione è di AVVA, nella cartella di AVVA, e la conoscenza scritta è di AVVA: nessun passaggio fra
// clienti. Ora si costruisce dal registro del cliente indicato (scope dal suo session.json), con una nota; senza registro
// di quel cliente resta 3.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { mkWs, seedSession, ROOT } from "../helpers/hook-env.mjs";

const SCRIPT = join(ROOT, "scripts/kb/atlas-build.mjs");
const run = (ws, args) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args, "--workspace", ws, "--json"], { encoding: "utf8", env: { ...process.env, JVC_WORKSPACE: ws, CLAUDE_PROJECT_DIR: "" } });
  let json = null;
  try { json = JSON.parse(r.stdout.trim().split("\n").pop()); } catch { json = null; }
  return { status: r.status, json, out: r.stdout + r.stderr };
};
const page = (sig, title, els) => ({ kind: "page", page_sig: sig, title, url_path: `/${sig.split("#")[0]}`, elements: [{ i: 0, parent: null, role: "heading", name: title, level: 1 }, ...els] });

test("atlas-build su sessione riusata (ACME → BETA): --customer ACME costruisce dal registro di ACME; un cliente senza registro resta 3", () => {
  const ws = mkWs("jvc-ab-reuse-");
  const sid = "sess-r";
  seedSession(ws, { sid, customer: "ACME", scope: "ADM", mode: "esplorazione" });
  const dir = join(ws, "customers/ACME/.sessions", sid, "atlas");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "pages.jsonl"), `${JSON.stringify(page("adm/users#utenti", "Utenti", [{ i: 1, parent: null, role: "textbox", name: "Codice utente" }, { i: 2, parent: null, role: "button", name: "Cerca" }]))}\n`);
  // la stessa sessione passa a BETA (use customer BETA): il puntatore ora indica BETA
  seedSession(ws, { sid, customer: "BETA", scope: "CAT", mode: "nrt" });
  const r = run(ws, ["--session", sid, "--customer", "ACME"]);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.json.customer, "ACME");
  assert.equal(r.json.scope, "ADM", "scope dal session.json di ACME, non da quello attuale (BETA×CAT)");
  assert.ok(r.json.written >= 1, r.out);
  assert.match(String(r.json.note ?? ""), /BETA/);
  // un cliente senza registro della sessione: resta il rifiuto
  const g = run(ws, ["--session", sid, "--customer", "GAMM"]);
  assert.equal(g.status, 3, g.out);
  // il cliente attuale (BETA) senza registro: errore d'uso come prima
  const b = run(ws, ["--session", sid]);
  assert.equal(b.status, 1, b.out);
});

// Prestazioni (AVVA ADM, 9860 SEL: atlas-build ~70 min, ~91% nella lettura e nel parsing YAML di ogni SEL a ogni
// esecuzione): i SEL del cliente si leggono da una cache su disco (<workspace>/.jvc/cache/), convalidata file per file da
// mtime e dimensione; si rilegge solo ciò che è cambiato. Stesso indice di prima (ordine, voci dell'Atlas, moduli).
test("buildIndex: SEL letti dalla cache convalidata da mtime e dimensione; file nuovi, cambiati o tolti si vedono", async () => {
  const { utimesSync, readdirSync, rmSync } = await import("node:fs");
  const { buildIndex } = await import("../../scripts/kb/atlas-build.mjs");
  const ws = mkWs("jvc-ab-cache-");
  const d = join(ws, "customers/ACME/kb/scopes/ADM/selectors");
  mkdirSync(d, { recursive: true });
  const sel = (n, label) => `id: C.ACME.ADM.SEL.${String(n).padStart(4, "0")}\ntype: SEL\nlabel: "${label}"\nrole: button\neffect: read\npage: adm/users#utenti\nmodule: Utenti\nstrategies:\n  - kind: role\n    value: button\n    name: "${label}"\n`;
  for (let n = 1; n <= 3; n++) writeFileSync(join(d, `C.ACME.ADM.SEL.${String(n).padStart(4, "0")}.yaml`), sel(n, `Pulsante ${n}`));
  writeFileSync(join(d, "C.ACME.ADM.SEL.0009.yaml"), sel(8, "Codice diverso dal nome del file"));
  const f1 = join(d, "C.ACME.ADM.SEL.0001.yaml");
  utimesSync(f1, 1700000000, 1700000000);   // secondi interi: si ripristina esattamente
  const view =(ix) => ({ atlas: ix.atlas.map((a) => [a.code, a.label, a.role, a.page, a.strategies.length]), sel: ix.selectors.map((s) => [s.id, s.label, s.page, s.module]) });
  const a = buildIndex(ws, "ACME", "ADM");
  assert.deepEqual(view(a).atlas, [1, 2, 3].map((n) => [`C.ACME.ADM.SEL.000${n}`, `Pulsante ${n}`, "button", "adm/users#utenti", 1]));
  assert.equal(a.selectors.length, 4, "il SEL con id diverso dal file resta fra gli oggetti (moduli), non nell'Atlas");
  assert.ok(readdirSync(join(ws, ".jvc/cache")).length >= 1, "cache scritta in .jvc/cache");
  // contenuto cambiato a parità di mtime e dimensione ⇒ vale la cache (prova che il file non si rilegge)
  writeFileSync(f1, sel(1, "Pulsante X"));
  utimesSync(f1, 1700000000, 1700000000);
  assert.equal(buildIndex(ws, "ACME", "ADM").atlas[0].label, "Pulsante 1");
  // file cambiato (dimensione), nuovo e tolto ⇒ riletti
  writeFileSync(f1, sel(1, "Pulsante uno cambiato"));
  writeFileSync(join(d, "C.ACME.ADM.SEL.0004.yaml"), sel(4, "Pulsante 4"));
  rmSync(join(d, "C.ACME.ADM.SEL.0002.yaml"));
  const b = buildIndex(ws, "ACME", "ADM");
  assert.deepEqual(view(b).atlas.map((x) => x[1]), ["Pulsante uno cambiato", "Pulsante 3", "Pulsante 4"]);
  // cache illeggibile ⇒ si rilegge tutto, stesso esito
  for (const f of readdirSync(join(ws, ".jvc/cache"))) writeFileSync(join(ws, ".jvc/cache", f), "{ rotto");
  assert.deepEqual(view(buildIndex(ws, "ACME", "ADM")), view(b));
});

// Stessa cache per atlasIndex, sul percorso caldo (observe-append a ogni lettura di pagina, step-check, capture): su AVVA
// ADM ogni snapshot rileggeva i 9860 SEL (hook con timeout di 60 s).
test("atlasIndex: voci dalla cache convalidata (prodotto e cliente); un SEL cambiato si rilegge", async () => {
  const { utimesSync, readdirSync } = await import("node:fs");
  const { atlasIndex } = await import("../../scripts/chrome/atlas.mjs");
  const ws = mkWs("jvc-ai-cache-");
  const dc = join(ws, "customers/ACME/kb/scopes/ADM/selectors");
  const dp = join(ws, "product/kb/scopes/ADM/selectors");
  for (const d of [dc, dp]) mkdirSync(d, { recursive: true });
  const sel = (code, label) => `id: ${code}\ntype: SEL\nlabel: "${label}"\nrole: button\nstrategies: [{kind: role, value: button, name: "${label}"}]\n`;
  writeFileSync(join(dp, "S.STD.ADM.SEL.0001.yaml"), sel("S.STD.ADM.SEL.0001", "Salva"));
  writeFileSync(join(dc, "C.ACME.ADM.SEL.0001.yaml"), sel("C.ACME.ADM.SEL.0001", "Cerca"));
  writeFileSync(join(dc, "note.yaml"), "id: note\n");
  const f = join(dc, "C.ACME.ADM.SEL.0001.yaml");
  utimesSync(f, 1700000000, 1700000000);
  // 10/12/2026 (punto 9 del piano velocità/stabilità): la convalida file per file si prova con la verifica completa
  // (trustMs 0); la lettura predefinita è incrementale e vede un SEL riscritto sul posto entro ATLAS_TRUST_MS
  // (test/kb/atlas-perf-equivalenza.test.mjs)
  const labels = (o = { trustMs: 0 }) => atlasIndex(ws, "ACME", "ADM", o).map((e) => `${e.code}=${e.label}/${e.role}/${e.strategies.length}`);
  assert.deepEqual(labels(), ["S.STD.ADM.SEL.0001=Salva/button/1", "C.ACME.ADM.SEL.0001=Cerca/button/1"]);
  assert.ok(readdirSync(join(ws, ".jvc/cache")).some((x) => x.startsWith("atlas-entry-")), "cache delle voci in .jvc/cache");
  writeFileSync(f, sel("C.ACME.ADM.SEL.0001", "Trova"));   // stessa dimensione, stesso mtime ⇒ vale la cache
  utimesSync(f, 1700000000, 1700000000);
  assert.equal(labels()[1], "C.ACME.ADM.SEL.0001=Cerca/button/1");
  writeFileSync(f, sel("C.ACME.ADM.SEL.0001", "Crea ordine"));
  assert.equal(labels()[1], "C.ACME.ADM.SEL.0001=Crea ordine/button/1");
  const { ATLAS_TRUST_MS } = await import("../../scripts/chrome/atlas.mjs");
  const t = Date.now();
  assert.equal(labels({ now: t })[1], "C.ACME.ADM.SEL.0001=Crea ordine/button/1", "lettura incrementale: verifica completa alla prima lettura");
  writeFileSync(f, sel("C.ACME.ADM.SEL.0001", "Crea ordine nuovo"));
  assert.equal(labels({ now: t + ATLAS_TRUST_MS })[1], "C.ACME.ADM.SEL.0001=Crea ordine nuovo/button/1", "riscrittura sul posto vista allo scadere della finestra");
});
