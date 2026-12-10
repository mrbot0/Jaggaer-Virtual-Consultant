// 10/12/2026 (ciclo 3 di bug fixing, area apprendimento): `learn brief --scope <S>` creava un BRF nuovo a ogni esecuzione
// (C.ACME.P2P.BRF.0001, .0002, …) anche a dati invariati. Il BRF è uno per scope e livello (§1.1, F8): rieseguirlo
// riusa lo stesso codice — invariato se il contenuto è lo stesso, aggiornato (revisione) se i pattern sono cambiati.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { validateItem } from "../../scripts/kb/validate-schema.mjs";
import { writeAnalysisItem } from "../../scripts/analysis/common.mjs";
import { ws09d, cli, SALT } from "../helpers/wp09d.mjs";

const GOLDEN = fileURLToPath(new URL("../golden/wp09d/", import.meta.url));
const LEARN = "scripts/digest/learn.mjs";

function seeded() {
  const ws = ws09d("jvc-c3-brief-");
  const f = join(ws, "tickets.csv");
  writeFileSync(f, readFileSync(join(GOLDEN, "tickets.csv"), "utf8"));
  assert.equal(cli(LEARN, ["tickets", f, "--customer", "ACME", "--write", "--json"], { ws, env: { JVC_PSEUDO_SALT: SALT } }).status, 0);
  assert.equal(cli(LEARN, ["patterns", "--customer", "ACME", "--write", "--json"], { ws }).status, 0);
  return ws;
}
const briefings = (ws) => readdirSync(join(ws, "customers/ACME/analysis/briefings")).filter((f) => f.endsWith(".yaml")).sort();

test("learn brief rieseguito a dati invariati: stesso codice, nessun secondo BRF (prima .0001 e .0002)", () => {
  const ws = seeded();
  const a = cli(LEARN, ["brief", "--customer", "ACME", "--scope", "P2P", "--json"], { ws });
  assert.equal(a.status, 0, a.stdout + a.stderr);
  const b = cli(LEARN, ["brief", "--customer", "ACME", "--scope", "P2P", "--json"], { ws });
  assert.equal(b.status, 0, b.stdout + b.stderr);
  assert.equal(b.json.code, a.json.code);
  assert.equal(b.json.status, "invariato");
  assert.deepEqual(briefings(ws), [`${a.json.code}.yaml`]);
});

test("learn brief dopo nuovi pattern: aggiorna lo stesso BRF (revisione 2, valido) invece di crearne un altro", () => {
  const ws = seeded();
  const a = cli(LEARN, ["brief", "--customer", "ACME", "--scope", "P2P", "--json"], { ws });
  assert.equal(a.json.status, "creato");
  // nuovi pattern dello scope (una seconda importazione). perf-2: rieseguire patterns sugli stessi ticket non crea più PAT
  // doppioni (upsert per firma), quindi la seconda importazione porta ticket nuovi con un sintomo nuovo.
  const f2 = join(ws, "tickets-2.csv");
  writeFileSync(f2, [readFileSync(join(GOLDEN, "tickets.csv"), "utf8").split(/\r?\n/)[0],
    "INC-2001;Fattura bloccata per differenza di prezzo;;Invoice;INV-PR-03;Prezzo ordine diverso dal prezzo fattura;Tolleranza non configurata;Configurare la tolleranza;Chiuso;Mario Rossi;Paolo Neri;P2P",
    "INC-2002;Fattura bloccata per differenza di prezzo;;Invoice;INV-PR-03;Prezzo ordine diverso dal prezzo fattura;Tolleranza non configurata;Configurare la tolleranza;Chiuso;Luca Verdi;Paolo Neri;P2P", ""].join("\n"));
  assert.equal(cli(LEARN, ["tickets", f2, "--customer", "ACME", "--write", "--json"], { ws, env: { JVC_PSEUDO_SALT: SALT } }).status, 0);
  assert.equal(cli(LEARN, ["patterns", "--customer", "ACME", "--write", "--json"], { ws }).status, 0);
  const b = cli(LEARN, ["brief", "--customer", "ACME", "--scope", "P2P", "--json"], { ws });
  assert.equal(b.status, 0, b.stdout + b.stderr);
  assert.equal(b.json.code, a.json.code);
  assert.equal(b.json.status, "aggiornato");
  assert.deepEqual(briefings(ws), [`${a.json.code}.yaml`]);
  const doc = YAML.parse(readFileSync(join(ws, "customers/ACME/analysis/briefings", `${a.json.code}.yaml`), "utf8"));
  assert.equal(doc.revision, 2);
  assert.equal(validateItem(doc).ok, true, validateItem(doc).errors?.join("; "));
});

test("learn brief con BRF duplicati già presenti (versioni precedenti): aggiorna il più recente e li riporta, senza crearne un terzo", () => {
  const ws = seeded();
  const a = cli(LEARN, ["brief", "--customer", "ACME", "--scope", "P2P", "--json"], { ws });
  // duplicato lasciato da una versione precedente del plugin (stesso scrittore, codice dal DB)
  const dup = writeAnalysisItem(ws, { level: "C", customer: "ACME", scope: "P2P", type: "BRF" }, (code) => ({ ...a.json.brief, id: code })).code;
  assert.equal(dup, "C.ACME.P2P.BRF.0002");
  const b = cli(LEARN, ["brief", "--customer", "ACME", "--scope", "P2P", "--json"], { ws });
  assert.equal(b.status, 0, b.stdout + b.stderr);
  assert.equal(b.json.code, dup);
  assert.deepEqual(b.json.duplicates, [a.json.code]);
  assert.equal(briefings(ws).length, 2);
});
