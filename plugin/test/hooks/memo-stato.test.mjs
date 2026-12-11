// Punto aperto 5 (11/12/2026): in un processo hook ogni guard chiama loadHookState, che rileggeva il puntatore e
// session.json e ricalcolava due realpath nativi (misura sul 3.5.0: session.json 5–7 letture per processo, puntatore
// 4–6, realpath nativi 12–23). Ora il testo dei file di stato resta in memoria finché la firma (mtime, ctime,
// dimensione, inode) non cambia e il processo non scrive con writeFileAtomic; ogni chiamata riceve oggetti nuovi.
// I conteggi passano per fs: readFileSync/openSync/realpathSync.native sono avvolti prima di caricare i moduli.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const reads = { session: 0, pointer: 0 };
const tally = (p) => {
  const s = typeof p === "string" ? p.replace(/\\/g, "/") : "";
  if (s.endsWith("/session.json")) reads.session++;
  else if (/\/\.jvc\/sessions\/[^/]+\.json$/.test(s)) reads.pointer++;
};
const realRead = fs.readFileSync;
fs.readFileSync = function (p, ...a) { tally(p); return realRead.call(this, p, ...a); };
const realOpen = fs.openSync;
fs.openSync = function (p, ...a) { tally(p); return realOpen.call(this, p, ...a); };
let natives = 0;
const realNative = fs.realpathSync.native;
fs.realpathSync.native = function (...a) { natives++; return realNative.apply(this, a); };
syncBuiltinESMExports();

const { loadHookState, isJvcWorkspace, writePointer, pointerFile } = await import("../../hooks/lib/workspace.mjs");
const { updateSessionFile, SessionStateError } = await import("../../hooks/lib/session-state.mjs");
const { envWs, sessionPath } = await import("../helpers/env-fixture.mjs");
const { ROOT } = await import("../helpers/hook-env.mjs");

const PAST = new Date(Date.now() - 60_000);
// File scritti «tempo fa»: un file modificato da meno di 2 s prima della lettura non si riusa (vedi l'ultimo test).
function setup() {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  fs.utimesSync(sessionPath(ws), PAST, PAST);
  fs.utimesSync(pointerFile(ws, "sess-1"), PAST, PAST);
  const env = { ...process.env, JVC_WORKSPACE: ws, CLAUDE_PLUGIN_ROOT: ROOT };
  delete env.CLAUDE_PROJECT_DIR;
  return { ws, env, input: { session_id: "sess-1", cwd: ws } };
}
const resetCounts = () => { reads.session = 0; reads.pointer = 0; natives = 0; };

test("punto 5: in un processo puntatore e session.json invariati si leggono una volta; ogni chiamata riceve oggetti nuovi", () => {
  const { env, input } = setup();
  resetCounts();
  const loads = Array.from({ length: 5 }, () => loadHookState(input, env));
  assert.equal(reads.session, 1, "session.json letto una volta");
  assert.equal(reads.pointer, 1, "puntatore letto una volta");
  assert.ok(loads[0].session && loads[0].pointer);
  for (const l of loads.slice(1)) {
    assert.deepEqual(l.session, loads[0].session);
    assert.deepEqual(l.pointer, loads[0].pointer);
    assert.notEqual(l.session, loads[0].session, "mai lo stesso oggetto: un chiamante che lo modifica non tocca gli altri");
    assert.notEqual(l.pointer, loads[0].pointer);
  }
  loads[0].session.mode = "cambiato";
  loads[0].session.env.allowed_hosts.push("evil.example.com");
  loads[0].pointer.customer = "BETA";
  const again = loadHookState(input, env);
  assert.deepEqual(again.session, loads[1].session);
  assert.equal(again.pointer.customer, "ACME");
});

test("punto 5: realpath della radice del workspace e del plugin calcolati una volta per processo", () => {
  const { ws, env } = setup();
  isJvcWorkspace(ws, env);
  resetCounts();
  for (let i = 0; i < 5; i++) assert.equal(isJvcWorkspace(ws, env), true);
  assert.equal(natives, 0, "nessun nuovo realpath nativo per percorsi già risolti");
  assert.equal(isJvcWorkspace(ROOT, env), false, "la radice del plugin resta esclusa");
});

test("punto 5: una scrittura del processo stesso (writeFileAtomic) invalida la memoria — puntatore e session.json", () => {
  const { ws, env, input } = setup();
  loadHookState(input, env);
  const written = updateSessionFile(sessionPath(ws), (s) => { s.scope = "ADM"; });
  writePointer(ws, "sess-1", "ACME", { budget: { max: 7 } });
  resetCounts();
  const st = loadHookState(input, env);
  assert.equal(reads.session, 1);
  assert.equal(reads.pointer, 1);
  assert.equal(st.session.updated_at, written.updated_at);
  assert.deepEqual(st.pointer.budget, { max: 7 });
});

test("punto 5: un'altra scrittura sul posto con stessa dimensione e stessa data di modifica si vede (la firma include ctime)", () => {
  const { ws, env, input } = setup();
  const before = loadHookState(input, env).session;
  const file = sessionPath(ws);
  const text = realRead(file, "utf8");
  const swapped = text.replace(/"sess-1"/, '"sess-2"');
  assert.equal(swapped.length, text.length);
  fs.writeFileSync(file, swapped);   // non atomica: il contatore delle scritture del processo non cambia
  fs.utimesSync(file, PAST, PAST);   // stessa mtime di prima
  assert.ok(before);
  assert.throws(() => loadHookState(input, env), SessionStateError, "session.json di un'altra sessione ⇒ illeggibile come prima");
});

test("punto 5: corrotto o cancellato — stesso esito di prima a ogni chiamata, nessun errore in memoria", () => {
  const { ws, env, input } = setup();
  assert.ok(loadHookState(input, env).session);
  const file = sessionPath(ws);
  fs.writeFileSync(file, "{");
  fs.utimesSync(file, PAST, PAST);
  assert.throws(() => loadHookState(input, env), SessionStateError);
  assert.throws(() => loadHookState(input, env), SessionStateError);
  fs.unlinkSync(file);
  assert.equal(loadHookState(input, env).session, null);
  fs.writeFileSync(pointerFile(ws, "sess-1"), "{");
  assert.throws(() => loadHookState(input, env), SyntaxError);
  fs.unlinkSync(pointerFile(ws, "sess-1"));
  assert.equal(loadHookState(input, env).pointer, null);
});

test("punto 5: un file modificato da meno di 2 s prima della lettura non si riusa (stessa firma possibile entro la granularità della data)", () => {
  const { ws, env, input } = setup();
  const file = sessionPath(ws);
  fs.writeFileSync(file, realRead(file, "utf8"));   // mtime = adesso
  resetCounts();
  loadHookState(input, env);
  loadHookState(input, env);
  assert.equal(reads.session, 2);
  assert.equal(reads.pointer, 1, "il puntatore, vecchio, resta in memoria");
});

test("punto 5: workspace e clienti diversi nello stesso processo non si mescolano", () => {
  const a = setup();
  const b = setup();
  fs.writeFileSync(join(b.ws, "customers/ACME/.sessions/sess-1/session.json"), realRead(sessionPath(b.ws), "utf8").replace('"scope": "ADM"', '"scope": "CAT"'));
  fs.utimesSync(sessionPath(b.ws), PAST, PAST);
  assert.equal(loadHookState(a.input, a.env).session.scope, "ADM");
  assert.equal(loadHookState(b.input, b.env).session.scope, "CAT");
  assert.equal(loadHookState(a.input, a.env).session.scope, "ADM");
});
