// 10/12/2026 (ciclo 3 di bug fixing, area apprendimento): le lezioni reali ENEL L.ENEL.XSC.LSN.0002/0003 dello
// scope-extractor portano `session: <sid> (codice SES non presente nell'header)` — l'header del prompt non aveva il codice
// di sessione e l'agente ha scritto il sid con un commento. `learn validate` le rifiutava «non fondata: sessione … non
// trovata» (difetto del produttore, non della lezione) e `--session SES…` non le trovava.
//   produttore: l'header del prompt porta `session` (codice SES, schema), il self-check (controllo 9) blocca una lezione
//               la cui sessione non è quella del compito;
//   validazione: tollerante e tracciata — riconosce il sid o il codice dentro il testo, normalizza `session` nel codice
//               SES e lo scrive in `validation.warnings`; la validazione prosegue sugli altri criteri.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseLesson } from "../../scripts/kb/lesson.mjs";
import { openDb } from "../../scripts/kb/db.mjs";
import { selfCheck } from "../../scripts/decide/self-check.mjs";
import { parsePromptHeader, renderPrompt, validatePrompt } from "../../scripts/admin/agent-prompt.mjs";
import { runSessionCli } from "../helpers/hook-env.mjs";

const LEARN = fileURLToPath(new URL("../../scripts/digest/learn.mjs", import.meta.url));
const PROMPT_TEMPLATE = fileURLToPath(new URL("../../templates/agent-prompt.md", import.meta.url));
const SID = "dd99617c-d1d7-486c-ac9b-6b131a6d445f";

function customerWithSession() {
  const ws = mkdtempSync(join(tmpdir(), "c3-lsn-"));
  const r = runSessionCli(["use", "customer", "ACME", "--new", "--session", SID, "--workspace", ws, "--json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const root = join(ws, "customers", "ACME");
  const code = JSON.parse(readFileSync(join(root, ".sessions", SID, "session.json"), "utf8")).session_code;
  assert.match(code, /^SES\.ACME\.\d{8}\.\d{3}$/);
  openDb(join(root, "knowledge.db")).close();
  return { ws, root, code };
}

// La forma della lezione reale ENEL L.ENEL.XSC.LSN.0002 (scope-extractor, ciclo ridotto, nessuna DEC).
const lesson = (session) => `---
id: L.ACME.XSC.LSN.0002
agent: scope-extractor
session: ${session}
task: "TSK.ACME.XSC.EXT.0001: completamento needs_llm (sessione 1 di N)"
scope: XSC
mode: nrt
decision_refs: []
strategy: STR-STOP-RECORD
epistemic_before: libresco
epistemic_after: libresco
surprises: 0
expected_outcomes: []
status: proposed
confidence: 0.0
portability_hypothesis: { class: ignota }
cluster_proposal: null
---
## 1. Contesto
Tre documenti, 93 item needs_llm nei raw.
## 2. Cosa ho tentato
Lettura dei raw e dei profili.
## 3. Cosa ho osservato
Il testo verbatim sta in parsed/.
## 4. Decisioni prese
Nessuna DEC (ciclo ridotto).
## 5. Esito
Status partial.
## 6. Lezione
Pianificare le sessioni per documento: proposta di un controllo di budget per documento.
## 7. Cosa NON generalizzerei
Il rapporto di residuo per tabelle di campi è specifico di questo cliente.
## 8. Domande aperte
Nessuna.
`;

const validate = (root, extra = []) => {
  const r = spawnSync(process.execPath, [LEARN, "validate", "--root", root, "--db", join(root, "knowledge.db"), ...extra, "--json"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout).results;
};

test("learn validate: `session: <sid> (codice SES non presente nell'header)` — sessione riconosciuta, normalizzata nel codice SES e tracciata; non più «non fondata: sessione non trovata»", () => {
  const { root, code } = customerWithSession();
  const file = join(root, "lessons", "L.ACME.XSC.LSN.0002.md");
  writeFileSync(file, lesson(`${SID} (codice SES non presente nell'header)`));
  const [res] = validate(root);
  assert.notEqual(res.reason, "non fondata", JSON.stringify(res));
  assert.equal(res.status, "validated");
  const fm = parseLesson(readFileSync(file, "utf8")).frontmatter;
  assert.equal(fm.session, code, "session normalizzata nel codice SES della sessione");
  assert.ok(fm.validation.warnings.some((w) => w.includes(SID) && w.includes(code)), JSON.stringify(fm.validation));
  assert.ok(!fm.validation.reasons.some((x) => /non trovata/.test(x)), JSON.stringify(fm.validation.reasons));
});

test("learn validate --session <SES>: trova anche la lezione che cita il sid (con o senza commento)", () => {
  const { root, code } = customerWithSession();
  writeFileSync(join(root, "lessons", "L.ACME.XSC.LSN.0002.md"), lesson(`${SID} (codice SES non presente nell'header)`));
  writeFileSync(join(root, "lessons", "L.ACME.XSC.LSN.0003.md"), lesson(SID).replace("L.ACME.XSC.LSN.0002", "L.ACME.XSC.LSN.0003").replace("Pianificare le sessioni per documento", "Pianificare per lotti"));
  const res = validate(root, ["--session", code]);
  assert.deepEqual(res.map((r) => r.code).sort(), ["L.ACME.XSC.LSN.0002", "L.ACME.XSC.LSN.0003"]);
  assert.ok(res.every((r) => r.status === "validated"), JSON.stringify(res));
});

test("learn validate: un riferimento di sessione irriconoscibile resta un motivo di rifiuto (nessuna sessione inventata)", () => {
  const { root } = customerWithSession();
  writeFileSync(join(root, "lessons", "L.ACME.XSC.LSN.0002.md"), lesson("sessione di ieri (non ricordo il codice)"));
  const [res] = validate(root);
  assert.equal(res.status, "rejected");
  assert.equal(res.reason, "non fondata");
});

test("produttore: l'header del prompt porta il codice di sessione `session` (schema), reso dal template", () => {
  const tpl = readFileSync(PROMPT_TEMPLATE, "utf8");
  const text = renderPrompt(tpl, {
    task_id: "MSG.SES.ACME.20261210.001.0001", session: "SES.ACME.20261210.001", customer: "ACME", scope: "XSC", mode: "nrt", tier: "T1", depth: "standard",
    budget_tokens: 50000, budget_minutes: 30, allowed_paths: ["customers/ACME/lessons/**"], task: "prova", inputs: {}, expected_output: {}, constraints: [], resume: null,
  });
  const h = parsePromptHeader(text);
  assert.equal(h.session, "SES.ACME.20261210.001");
  assert.equal(validatePrompt(h).ok, true, validatePrompt(h).errors?.join("; "));
  assert.equal(validatePrompt({ ...h, session: "dd99617c (codice SES non presente)" }).ok, false, "solo un codice SES");
});

test("produttore: self-check (controllo 9) blocca una lezione la cui sessione non è il codice SES né il sid del compito", () => {
  const md = (s) => lesson(s);
  const session = { session_id: SID, session_code: "SES.ACME.20261210.001", customer: "ACME", scope: "XSC", surprises: [], pending: {}, ledger: {} };
  const report = { task_id: "T-1", status: "partial", output: {}, cognitive_trace: { epistemic: { shape_before: "libresco", shape_after: "libresco" }, decisions: [], surprises: [] }, lesson: "L.ACME.XSC.LSN.0002" };
  const run = (s) => selfCheck({ report, session, lesson: md(s), kbExists: () => true, depth: "rapida" }).failed.filter((f) => f.n === 9);
  assert.match(run(`${SID} (codice SES non presente nell'header)`)[0]?.reason ?? "", /sessione/);
  assert.match(run("SES.ACME.20261209.004")[0]?.reason ?? "", /SES\.ACME\.20261210\.001/);
  assert.deepEqual(run("SES.ACME.20261210.001"), []);
  assert.deepEqual(run(SID), []);
});
