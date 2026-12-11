// 11/12/2026 (punto aperto 2, lasciato da perf-2): `xray defect` e `evidence contact-sheet` riportavano gli errori della
// selezione delle evidenze (piani, checkpoint o metadati EVD illeggibili: evidenze forse mancanti) solo come avvisi, con
// exit 0 e ok:true. Regola dell'utente («quando va in errore non si deve bloccare subito ma deve fare quello che può e
// tracciare l'errore»), come gli altri script di perf-2 (evidence select): si prosegue — il Defect si costruisce, scrive e
// apre, il desk si scrive — ma con errori l'uscita è 2 con ok:false, partial:true, `errors` e ogni errore su stderr.
// Contact sheet: anche un'evidenza il cui file manca dal dossier è un errore (desk incompleto); un file fuori da runs/
// resta un avviso (rifiuto voluto, non un guasto). Cartelle temporanee, ALM simulato: mai dati reali.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import YAML from "yaml";
import { mkWs } from "../helpers/hook-env.mjs";
import { buildDesk, run as deskRun } from "../../scripts/evidence/contact-sheet.mjs";
import { run as defectRun } from "../../scripts/xray/defect.mjs";

const RUN = "RUN.ACME.20261211.1000.P2P";
const CASE = "NRT.ACME.P2P.NEG.0001";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const cdir = (ws) => join(ws, "customers/ACME/runs", RUN, "cases", CASE);

function seedRun(ws, { broken = true, missing = false } = {}) {
  mkdirSync(join(cdir(ws), "evidence"), { recursive: true });
  writeFileSync(join(cdir(ws), "plan.json"), JSON.stringify({ plan_id: `PLAN.${CASE}`, customer: "ACME", env: "sandbox", goal: "g",
    steps: [{ n: 1, verb: "NAVIGATE", action_class: "ACT-OBS" }, { n: 2, verb: "FILL", action_class: "ACT-OBS" }, { n: 3, verb: "SAVE", action_class: "ACT-CREATE" }] }));
  writeFileSync(join(cdir(ws), "evidence", "01.png"), PNG);
  writeFileSync(join(cdir(ws), "evidence", "01.yaml"), YAML.stringify({ id: "EV-01", type: "EVD", plan: `PLAN.${CASE}`, step: 3, scope: "P2P", kind: "failure", caption: "passo 3",
    file: `customers/ACME/runs/${RUN}/cases/${CASE}/evidence/01.png`, sha256: "sha-01", profile: "strict", publishable: true, ts: "2026-12-11T10:00:00Z" }));
  if (missing) writeFileSync(join(cdir(ws), "evidence", "03.yaml"), YAML.stringify({ id: "EV-03", type: "EVD", plan: `PLAN.${CASE}`, step: 3, scope: "P2P", kind: "failure", caption: "file sparito",
    file: `customers/ACME/runs/${RUN}/cases/${CASE}/evidence/03.png`, sha256: "sha-03", profile: "strict", publishable: true, ts: "2026-12-11T10:00:01Z" }));
  if (broken) writeFileSync(join(cdir(ws), "evidence", "02.yaml"), "type: [EVD\n");
}
async function captured(fn) {
  const out = []; const err = [];
  const log = console.log; const error = console.error;
  console.log = (s) => out.push(String(s)); console.error = (s) => err.push(String(s));
  try { return { code: await fn(), out, err }; } finally { console.log = log; console.error = error; }
}

test("defect: errori di selezione delle evidenze ⇒ Defect costruito e scritto, ma exit 2 con ok:false, partial:true, errors e stderr; senza errori exit 0", async () => {
  const ws = mkWs("jvc-sel-def-");
  seedRun(ws);
  const env = { JVC_ALM_ADAPTER: "mock" };
  const args = [`case=${CASE}`, `run=${RUN}`, "step=3", "summary=Totale errato", "id=F-001", "--customer", "ACME", "--workspace", ws, "--json"];
  let c = await captured(() => defectRun(args, env));
  assert.equal(c.code, 2, c.out.join("\n") + c.err.join("\n"));
  let j = JSON.parse(c.out.at(-1));
  assert.equal(j.ok, false);
  assert.equal(j.partial, true);
  assert.equal(j.errors.length, 1, JSON.stringify(j.errors));
  assert.match(j.errors[0].file.replace(/\\/g, "/"), /evidence\/02\.yaml$/);
  assert.match(j.errors[0].error, /EVD illeggibili/);
  assert.ok(c.err.some((l) => /02\.yaml/.test(l)), c.err.join("\n"));
  const f = join(ws, "customers/ACME/runs", RUN, "defects/F-001.json");
  assert.ok(existsSync(f), "il Defect è scritto comunque");
  const d = JSON.parse(readFileSync(f, "utf8"));
  assert.deepEqual(d.defect.attachments.map((a) => a.filename), ["EV-01.png"], "le evidenze leggibili restano");
  assert.ok(d.warnings.some((w) => /evidenze forse incomplete/.test(w)), "traccia anche nel file del Defect");
  // --publish: si apre comunque (mock), l'uscita resta parziale
  c = await captured(() => defectRun([...args, "--publish"], env));
  assert.equal(c.code, 2, c.out.join("\n"));
  j = JSON.parse(c.out.at(-1));
  assert.equal(j.partial, true);
  assert.equal(typeof j.published?.key, "string", JSON.stringify(j.published));
  // file corretto ⇒ ok:true, exit 0, nessun errors
  rmSync(join(cdir(ws), "evidence", "02.yaml"));
  c = await captured(() => defectRun(args, env));
  assert.equal(c.code, 0, c.out.join("\n"));
  j = JSON.parse(c.out.at(-1));
  assert.equal(j.ok, true);
  assert.equal(j.errors, undefined);
});

test("contact sheet: errori di selezione e file d'evidenza mancante ⇒ desk scritto, errors in buildDesk; CLI exit 2 con ok:false, partial:true e stderr; senza errori exit 0", async () => {
  const ws = mkWs("jvc-sel-desk-");
  seedRun(ws, { broken: true, missing: true });
  const r = buildDesk(ws, { customer: "ACME", release: "R26.1", runs: [RUN] });
  assert.ok(existsSync(r.index), "il desk si scrive comunque");
  assert.equal(r.images, 1);
  const files = r.errors.map((e) => `${e.file}`.replace(/\\/g, "/"));
  assert.equal(r.errors.length, 2, JSON.stringify(r.errors));
  assert.ok(files.some((f) => f.endsWith("evidence/02.yaml")), JSON.stringify(r.errors));
  assert.ok(r.errors.some((e) => /mancante/.test(e.error) && /03\.png$/.test(e.file)), JSON.stringify(r.errors));
  assert.ok(r.errors.every((e) => e.run === RUN));
  const cli = (extra = []) => captured(() => deskRun(["--release", "R26.1", "--run", RUN, "--customer", "ACME", "--workspace", ws, "--json", ...extra], {}));
  let c = await cli();
  assert.equal(c.code, 2, c.out.join("\n") + c.err.join("\n"));
  let j = JSON.parse(c.out.at(-1));
  assert.equal(j.ok, false);
  assert.equal(j.partial, true);
  assert.equal(j.errors.length, 2);
  assert.ok(c.err.some((l) => /02\.yaml/.test(l)) && c.err.some((l) => /03\.png/.test(l)), c.err.join("\n"));
  rmSync(join(cdir(ws), "evidence", "02.yaml"));
  rmSync(join(cdir(ws), "evidence", "03.yaml"));
  c = await cli();
  assert.equal(c.code, 0, c.out.join("\n") + c.err.join("\n"));
  j = JSON.parse(c.out.at(-1));
  assert.equal(j.ok, true);
  assert.deepEqual(j.errors, []);
});
