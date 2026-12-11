// 11/12/2026 (punto aperto 3): le istruzioni dicevano due cose diverse sugli script nella pagina in esplorazione — per
// l'agent-manager l'esplorazione li escludeva («mai cancellazioni, upload, script»), per lo scope-expert erano ammessi.
// Comportamento reale dei guard (non cambiato): la capacità `script_nella_pagina` della policy unica
// (hooks/lib/policy-profiles.json) è concessa solo dal profilo esplorazione — modalità esplorazione, sandbox o
// pre-produzione, nessun piano attivo — e guard-environment e guard-config-scope la interrogano; con un piano attivo,
// nelle altre modalità e in produzione gli script sono negati (il motivo del diniego dice «in ogni ambiente»). Qui: il
// fatto della policy e i testi che lo raccontano (agenti, riferimenti, skill del manager, comandi dell'esplorazione).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../helpers/hook-env.mjs";
import { allows } from "../../hooks/lib/policy.mjs";

const read = (p) => readFileSync(join(ROOT, p), "utf8");
const REFS = readdirSync(join(ROOT, "agent-references", "scope-expert")).filter((f) => f.endsWith(".md")).map((f) => `agent-references/scope-expert/${f}`);
const FILES = ["agents/scope-expert.md", ...REFS, "skills/agent-manager/SKILL.md",
  ...readdirSync(join(ROOT, "skills", "agent-manager", "references")).filter((f) => f.endsWith(".md")).map((f) => `skills/agent-manager/references/${f}`),
  "commands/use.md", "commands/ops.md", "agents/analytics-learner.md"];

test("policy (fatto di partenza): script nella pagina solo nel profilo esplorazione, in sandbox e pre-produzione senza piano", () => {
  for (const type of ["sandbox", "preprod"]) assert.equal(allows({ mode: "esplorazione", env: { type } }, "script_nella_pagina"), true, type);
  assert.equal(allows({ mode: "esplorazione", env: { type: "sandbox" }, active_plan: { plan_id: "P1", step: 1 } }, "script_nella_pagina"), false, "piano attivo");
  for (const mode of ["nrt", "config", "ops", "diag"]) assert.equal(allows({ mode, env: { type: "sandbox" } }, "script_nella_pagina"), false, mode);
  assert.equal(allows({ mode: "esplorazione", env: { type: "prod" } }, "script_nella_pagina"), false, "produzione");
});

test("nessun testo esclude gli script dall'esplorazione né li dice negati ovunque", () => {
  const bad = [
    /\bmai\b[^.\n]*\bupload\b[^.\n]*\bscript\b/i,                   // «mai cancellazioni, upload, script»
    /script[^.\n]{0,40}\bnegati ovunque\b/i,
    /script[^.\n]{0,40}\bnegati in ogni ambiente\b/i,
    /esplorazione[^.\n]{0,60}\bescl[a-z]*\b[^.\n]{0,40}\bscript\b/i,
  ];
  for (const p of FILES) {
    const t = read(p).replace(/\s*\n\s*/g, " ");
    for (const re of bad) assert.doesNotMatch(t, re, `${p}: ${re}`);
  }
});

test("scope-expert, agent-manager e comandi dell'esplorazione: script ammessi in esplorazione, negati fuori", () => {
  const flat = (p) => read(p).replace(/\s*\n\s*/g, " ");
  const se = flat("agents/scope-expert.md");
  assert.match(se, /\*\*script nella pagina\*\*[^.]*ammessi solo in esplorazione/i);
  assert.match(se, /\*\*script nella pagina\*\*[^.]*piano attivo[^.]*produzione/i, "dove sono negati");
  assert.match(flat("agent-references/scope-expert/esplorazione.md"), /script nella pagina/);
  for (const p of ["skills/agent-manager/SKILL.md", "skills/agent-manager/references/esplorazione-e-dinieghi.md", "commands/ops.md"]) {
    assert.match(flat(p), /script nella pagina[^.;]*(ammess|negati fuori dall'esplorazione)/i, p);
  }
  const use = flat("commands/use.md");
  assert.match(use, /script nella pagina sono negati fuori dall'esplorazione/);
  assert.match(use, /esplorazione\*\*[^;]*script nella pagina/, "l'esplorazione li comprende");
});
