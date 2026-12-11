// 11/12/2026 — punti aperti, punto 4: il pre-dispatch (PreToolUse, tutti i guard) è fail-closed al suo interno (eccezione ⇒
// deny), ma se il processo non parte, esce con un codice diverso da 0 e 2, supera il timeout o stampa un JSON non valido,
// Claude Code per default lascia proseguire la chiamata: «On PreToolUse, a timed-out command … hook doesn't block the tool
// call … To block the call when the hook times out, set onFailure: "block"» (code.claude.com/docs/en/hooks, campo onFailure,
// Claude Code ≥ 2.1.295). Con "block" un guasto del pre-dispatch blocca la chiamata come l'exit 2. Solo lì: su PostToolUse la
// chiamata è già avvenuta, su UserPromptSubmit e SessionStart un guasto bloccherebbe il prompt o la sessione.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../helpers/hook-env.mjs";

const HOOKS = JSON.parse(readFileSync(join(ROOT, "hooks/hooks.json"), "utf8")).hooks;
const all = Object.entries(HOOKS).flatMap(([event, groups]) => groups.flatMap((g) => g.hooks.map((h) => ({ event, matcher: g.matcher, ...h }))));

test("hooks.json: il pre-dispatch blocca la chiamata se fallisce o scade (onFailure: block)", () => {
  const pre = all.filter((h) => h.event === "PreToolUse");
  assert.equal(pre.length, 1, "un solo hook PreToolUse: il dispatcher");
  assert.match(pre[0].command, /hooks\/scripts\/pre-dispatch\.mjs/);
  assert.equal(pre[0].onFailure, "block");
  assert.ok(Number.isInteger(pre[0].timeout) && pre[0].timeout > 0, "timeout esplicito: allo scadere la chiamata è bloccata");
  assert.notEqual(pre[0].async, true, "un hook in background non blocca (onFailure senza effetto)");
});

test("hooks.json: onFailure solo con i valori ammessi e solo sul pre-dispatch", () => {
  for (const h of all) {
    if (!("onFailure" in h)) continue;
    assert.ok(["continue", "block"].includes(h.onFailure), `${h.event}: ${h.onFailure}`);
    assert.equal(h.event, "PreToolUse", `${h.event}: un guasto bloccherebbe il prompt, la sessione o non avrebbe effetto`);
  }
});
