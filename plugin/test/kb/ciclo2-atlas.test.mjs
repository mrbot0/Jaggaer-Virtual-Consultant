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
