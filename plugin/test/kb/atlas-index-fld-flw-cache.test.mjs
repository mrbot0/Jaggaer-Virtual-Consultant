// 11/12/2026 (punto aperto 4, lasciato da perf-3): buildIndex di atlas-build rileggeva a ogni esecuzione tutti i FLD
// (~820 su AVVA ADM) e le FLW (~119) con YAML.parse, senza cache. Ora la stessa cache incrementale dei SEL e di
// atlasIndex (scripts/lib/yaml-dir-cache.mjs: mtime e dimensione per file; nomi + mtime della cartella con la finestra di
// fiducia): chi scrive (atlas-build, atlas-write, atlas-warm) legge con la verifica completa (trustMs 0), quindi vede
// subito anche un file riscritto sul posto (enrichField). Ogni prova confronta con la lettura di prima: readdir, YAML.parse
// di ogni file, solo i valori «veri», nello stesso ordine — oggetti interi, identici (impronta dell'indice invariata).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import YAML from "yaml";
import { buildIndex } from "../../scripts/kb/atlas-build.mjs";
import { scopeFields, scopeItemsCached, writeDraft, enrichField } from "../../scripts/kb/atlas-write.mjs";
import { atlasWarm } from "../../scripts/kb/atlas-warm.mjs";
import { ATLAS_TRUST_MS } from "../../scripts/chrome/atlas.mjs";
import { writeFileAtomic } from "../../hooks/lib/fsx.mjs";

const scopeDir = (w, d) => join(w, "customers", "ACME", "kb", "scopes", "P2P", d);
function ws() {
  const w = mkdtempSync(join(tmpdir(), "atlas-fldflw-"));
  for (const d of ["fields", "flows", "selectors"]) mkdirSync(scopeDir(w, d), { recursive: true });
  for (let i = 1; i <= 6; i++) {
    const n = String(i).padStart(4, "0");
    writeFileSync(join(scopeDir(w, "fields"), `C.ACME.P2P.FLD.${n}.yaml`), YAML.stringify({ id: `C.ACME.P2P.FLD.${n}`, type: "FLD", label: { it: `Campo ${i}` }, document: "Ordine",
      ...(i % 2 ? { module: "Acquisti › Ordini" } : {}), mandatory: { kind: i === 1 ? "always" : "undocumented" }, notes: `valori osservati: A${i} · B${i}`, facets: { F12: "attivo" }, sources: [{ kind: "osservazione-chrome", ts: "2026-12-11T10:00:00Z" }] }));
  }
  for (let i = 1; i <= 3; i++) {
    const n = String(i).padStart(4, "0");
    writeFileSync(join(scopeDir(w, "flows"), `C.ACME.P2P.FLW.${n}.yaml`), YAML.stringify({ id: `C.ACME.P2P.FLW.${n}`, type: "FLW", title: `Percorso: Pagina ${i}`, ...(i === 2 ? { module: "Acquisti" } : {}),
      steps: [{ n: 1, verb: "NAVIGATE", target: { url_pattern: "/" } }, { n: 2, verb: "CLICK", target: `C.ACME.P2P.SEL.000${i}`, expect: { page_sig: `/p${i}` } }] }));
  }
  // casi limite della lettura di prima: YAML rotto (scartato), vuoto o null (scartato), scalare (tenuto: è «vero»)
  writeFileSync(join(scopeDir(w, "fields"), "C.ACME.P2P.FLD.0090.yaml"), "label: [rotto\n");
  writeFileSync(join(scopeDir(w, "fields"), "C.ACME.P2P.FLD.0091.yaml"), "");
  writeFileSync(join(scopeDir(w, "flows"), "C.ACME.P2P.FLW.0092.yaml"), "null\n");
  writeFileSync(join(scopeDir(w, "flows"), "nota.yaml"), "solo testo\n");
  writeFileSync(join(scopeDir(w, "flows"), "leggimi.txt"), "non yaml");
  return w;
}
// Oracolo: la lettura di prima (scopeFields e scopeItems di atlas-build fino alla 3.5.0)
const oldRead = (w, d) => readdirSync(scopeDir(w, d)).filter((f) => f.endsWith(".yaml"))
  .map((f) => { try { return YAML.parse(readFileSync(join(scopeDir(w, d), f), "utf8")); } catch { return null; } }).filter(Boolean);
const cacheFiles = (w, kind) => (existsSync(join(w, ".jvc", "cache")) ? readdirSync(join(w, ".jvc", "cache")).filter((f) => f.startsWith(`${kind}-`)) : []);
const same = (w) => {
  const idx = buildIndex(w, "ACME", "P2P");
  assert.deepStrictEqual(idx.fields, oldRead(w, "fields"));
  assert.deepStrictEqual(idx.flows, oldRead(w, "flows"));
  return idx;
};

test("buildIndex: FLD e FLW identici alla lettura di prima (oggetti interi, ordine, casi limite) alla prima lettura e dalla cache", () => {
  const w = ws();
  const a = same(w);
  assert.equal(a.fields.length, 6);
  assert.equal(a.flows.length, 4, "3 FLW + lo scalare «solo testo», come prima");
  assert.equal(cacheFiles(w, "atlas-fld").length, 1, "cache dei FLD scritta");
  assert.equal(cacheFiles(w, "atlas-flw").length, 1, "cache delle FLW scritta");
  const b = same(w);
  assert.equal(JSON.stringify(b), JSON.stringify(a), "stessa impronta dell'indice");
  // la seconda lettura viene davvero dalla cache: una proiezione alterata a mano (stesso mtime e dimensione) si vede
  const cf = join(w, ".jvc", "cache", cacheFiles(w, "atlas-fld")[0]);
  const c = JSON.parse(readFileSync(cf, "utf8"));
  c.files["C.ACME.P2P.FLD.0002.yaml"].v.notes = "dalla cache";
  writeFileSync(cf, JSON.stringify(c));
  assert.equal(buildIndex(w, "ACME", "P2P").fields.find((f) => f.id === "C.ACME.P2P.FLD.0002").notes, "dalla cache");
  assert.equal(scopeFields(w, "ACME", "P2P").find((f) => f.id === "C.ACME.P2P.FLD.0002").notes, "dalla cache", "scopeFields usa la stessa cache");
});

test("chi scrive (trustMs 0): file aggiunti, tolti, sostituiti o riscritti sul posto si vedono subito; cache illeggibile ⇒ lettura dal disco", () => {
  const w = ws();
  same(w);
  writeFileSync(join(scopeDir(w, "fields"), "C.ACME.P2P.FLD.0007.yaml"), YAML.stringify({ id: "C.ACME.P2P.FLD.0007", label: { it: "Nuovo" }, document: "Ordine" }));
  rmSync(join(scopeDir(w, "flows"), "C.ACME.P2P.FLW.0003.yaml"));
  same(w);
  const f1 = join(scopeDir(w, "fields"), "C.ACME.P2P.FLD.0001.yaml");
  writeFileAtomic(f1, readFileSync(f1, "utf8").replace("Campo 1", "Campo uno rinominato"));
  same(w);
  // riscrittura sul posto (come enrichField: writeFileSync, mtime della cartella invariato)
  writeFileSync(f1, readFileSync(f1, "utf8").replace(/notes: .*/, 'notes: "valori osservati: A1 · B1 · C1 sul posto"'));
  assert.equal(same(w).fields.find((f) => f.id === "C.ACME.P2P.FLD.0001").notes, "valori osservati: A1 · B1 · C1 sul posto");
  for (const f of cacheFiles(w, "atlas-f")) writeFileSync(join(w, ".jvc", "cache", f), "{ rotta");
  same(w);
});

test("finestra di fiducia (lettori): stessa cartella entro trustMs ⇒ cache senza stat; aggiunte viste subito; riscrittura sul posto entro la finestra, poi esatta", () => {
  const w = ws();
  let t = Date.now();
  const idx = () => buildIndex(w, "ACME", "P2P", { trustMs: ATLAS_TRUST_MS, now: t });
  assert.deepStrictEqual(idx().fields, oldRead(w, "fields"), "verifica completa registrata");
  assert.deepStrictEqual(idx().fields, oldRead(w, "fields"), "dalla cache, nella finestra");
  writeFileSync(join(scopeDir(w, "flows"), "C.ACME.P2P.FLW.0004.yaml"), YAML.stringify({ id: "C.ACME.P2P.FLW.0004", title: "Percorso: nuova" }));
  assert.deepStrictEqual(idx().flows, oldRead(w, "flows"), "file aggiunto: verifica completa subito");
  const f2 = join(scopeDir(w, "fields"), "C.ACME.P2P.FLD.0002.yaml");
  writeFileSync(f2, readFileSync(f2, "utf8").replace(/notes: .*/, "notes: sul posto"));
  assert.ok(["valori osservati: A2 · B2", "sul posto"].includes(idx().fields.find((f) => f.id === "C.ACME.P2P.FLD.0002").notes), "entro la finestra: vecchia o nuova");
  assert.deepStrictEqual(buildIndex(w, "ACME", "P2P").fields, oldRead(w, "fields"), "chi scrive (predefinito trustMs 0): sempre esatto");
  t += ATLAS_TRUST_MS;
  assert.deepStrictEqual(idx().fields, oldRead(w, "fields"), "dopo la finestra: verifica completa");
});

test("atlas-warm riscalda anche le cache di FLD e FLW; atlas-write (doppioni) ed enrichField leggono i FLD dalla cache con la verifica completa", () => {
  const w = ws();
  const r = atlasWarm({ ws: w, customer: "ACME", scope: "P2P" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.skipped, undefined, JSON.stringify(r));
  assert.equal(cacheFiles(w, "atlas-fld").length, 1, readdirSync(join(w, ".jvc", "cache")).join(", "));
  assert.equal(cacheFiles(w, "atlas-flw").length, 1);
  assert.deepStrictEqual(scopeItemsCached(w, "ACME", "P2P", "flows"), oldRead(w, "flows"));
  // atlas-write senza indice (codici dal DB: cartella nuova): doppione di un FLD esistente visto dalla cache verificata
  const v = mkdtempSync(join(tmpdir(), "atlas-fldflw-w-"));
  mkdirSync(join(v, "customers", "ACME"), { recursive: true });
  const fld = (label) => ({ type: "FLD", label, document: "Ordine", field_type: "list", options: ["EUR", "USD"] });
  const draft = (items) => ({ ws: v, customer: "ACME", scope: "P2P", tolerant: true, draft: { page: { signature: "/po#x", title: "Ordine" }, items } });
  const d1 = writeDraft(draft([fld("Divisa"), fld("Incoterm")]));
  assert.equal(d1.written.length, 2, JSON.stringify(d1));
  assert.deepStrictEqual(scopeFields(v, "ACME", "P2P"), oldRead(v, "fields"));
  const d2 = writeDraft(draft([fld("Divisa"), fld("Pagamento")]));
  assert.deepEqual(d2.skipped.map((s) => s.existing), [d1.written[0].code], JSON.stringify(d2));
  assert.equal(d2.written.length, 1, JSON.stringify(d2));
  assert.deepStrictEqual(scopeFields(v, "ACME", "P2P"), oldRead(v, "fields"), "il FLD appena scritto si vede");
  const code = d1.written[0].code;
  assert.equal(enrichField({ ws: v, customer: "ACME", scope: "P2P", code, options: ["CHF", "GBP"] }), true);
  assert.deepStrictEqual(scopeFields(v, "ACME", "P2P"), oldRead(v, "fields"), "arricchimento sul posto visto subito");
  assert.match(scopeFields(v, "ACME", "P2P").find((f) => f.id === code).notes, /CHF · GBP/);
});
