// Punti aperti pa-1, punto 1: units_fts aggiornata per rowid (lo stesso della riga in units) invece che per `code`
// (colonna UNINDEXED: ogni cancellazione scorreva tutta la tabella, costo quadratico). Requisiti: stesso contenuto
// indicizzato, stessi risultati e punteggi di `kb units` (bm25, filtri, prossimità) e della ricerca FTS diretta di
// digest-plan; un DB scritto dal codice precedente (rowid FTS disallineati) si riallinea da sé senza doppioni.
// Dati sintetici (nessun dato reale).
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../../scripts/kb/db.mjs";
import { upsertUnits, units, linkSubjectUnits, ftsQuery, realignFts } from "../../scripts/kb/units.mjs";
import { unitHash, docIdToken } from "../../scripts/ingest/segment.mjs";

const WORDS = ["fornitore", "qualifica", "ordine", "contratto", "catalogo", "fattura", "approvazione", "centro", "costo", "obbligatorio",
  "campo", "sezione", "gara", "offerta", "valutazione", "rischio", "magazzino", "consegna", "richiesta", "acquisto", "budget", "workflow"];
function rng(seed) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32); }
const TYPES = ["regola", "nota", "definizione", "procedura"];
function makeUnits(doc, from, n, seed, { docToken = docIdToken(doc) } = {}) {
  const r = rng(seed);
  return Array.from({ length: n }, (_, i) => {
    const k = from + i;
    const text = Array.from({ length: 6 + Math.floor(r() * 18) }, () => WORDS[Math.floor(r() * WORDS.length)]).join(" ") + ` numero ${k}.`;
    const ch = `${1 + Math.floor(k / 10)} Capitolo ${WORDS[k % WORDS.length]}`;
    return { id: `U.${docToken}.${String(k).padStart(4, "0")}`, doc, type: TYPES[k % TYPES.length], text, hash: unitHash(text),
      context: { chapter: ch, section: k % 3 ? `Sezione ${k % 7}` : null, section_path: `${1 + Math.floor(k / 10)}.${k % 7}`, page: null, prev: null, next: null } };
  });
}

// il codice di prima (per il confronto): cancellazione per codice, inserimento senza rowid
function legacyUpsert(db, list) {
  const get = db.prepare("select hash, doc from units where code=?");
  const up = db.prepare(`insert into units(code, doc, doc_id, type, section, section_path, chapter, page, lang, text, hash, prev, next, path, updated_at)
    values (@code,@doc,@doc_id,@type,@section,@section_path,@chapter,@page,@lang,@text,@hash,@prev,@next,@path,@updated_at)
    on conflict(code) do update set doc=excluded.doc, doc_id=excluded.doc_id, type=excluded.type, section=excluded.section, section_path=excluded.section_path,
    chapter=excluded.chapter, page=excluded.page, lang=excluded.lang, text=excluded.text, hash=excluded.hash, prev=excluded.prev, next=excluded.next,
    path=excluded.path, updated_at=excluded.updated_at`);
  const del = db.prepare("delete from units_fts where code=?");
  const ins = db.prepare("insert into units_fts(code, text, section) values (?,?,?)");
  db.transaction(() => {
    for (const u of list) {
      const prev = get.get(u.id);
      if (prev?.hash === u.hash && prev?.doc === u.doc) continue;
      up.run({ code: u.id, doc: u.doc, doc_id: null, type: u.type, section: u.context?.section ?? null, section_path: u.context?.section_path ?? null,
        chapter: u.context?.chapter ?? null, page: null, lang: null, text: u.text, hash: u.hash, prev: null, next: null, path: null, updated_at: "2026-12-11T00:00:00.000Z" });
      del.run(u.id);
      ins.run(u.id, u.text, `${u.context?.chapter ?? ""} ${u.context?.section ?? ""}`.trim());
    }
  })();
}

const A = "C.ACME.XSC.DOC.0001", B = "C.ACME.XSC.DOC.0002", C = "C.ACME.XSC.DOC.0003";
// sequenza di scritture: documenti nuovi, ripetizione invariata, riscritture (hash nuovo), nuova versione che riprende i
// codici (doc diverso), documento aggiunto dopo le riscritture, seconda riscrittura
const STEPS = [
  () => [...makeUnits(A, 1, 60, 1), ...makeUnits(B, 1, 60, 2)],
  () => makeUnits(A, 1, 60, 1),
  () => makeUnits(A, 5, 20, 3),
  () => makeUnits(`${A}.v2`, 30, 40, 4, { docToken: docIdToken(A) }),
  () => makeUnits(C, 1, 50, 5),
  () => [...makeUnits(B, 10, 25, 6), ...makeUnits(C, 40, 20, 7)],
];
const QUERIES = ["fornitore qualifica", "centro di costo obbligatorio", "ordine", "workflow approvazione budget", "consegna magazzino richiesta acquisto",
  "numero 17", "Capitolo catalogo", "sezione", "gara offerta valutazione rischio", "fattura contratto"];

function view(db) {
  const fts = db.prepare("select code, text, section from units_fts order by code").all();
  const unitsRows = db.prepare("select code, doc, type, section, section_path, chapter, text, hash from units order by code").all();
  const search = [];
  for (const q of QUERIES) {
    search.push(units(db, { query: q, top: 50 }));
    search.push(units(db, { query: q, doc: A, top: 20 }));
    search.push(units(db, { query: q, type: "regola", top: 20 }));
    search.push(units(db, { query: q, near: "C.ACME.P2P.FLW.0001", top: 30 }));
    // la ricerca FTS diretta di digest-plan (solo i codici)
    search.push(db.prepare("select code from units_fts where units_fts match ? limit 400").all(ftsQuery(q)).map((r) => r.code).sort());
  }
  return { fts, unitsRows, search };
}
const aligned = (db) => {
  const n = db.prepare("select count(*) as n from units").get().n;
  const f = db.prepare("select count(*) as n from units_fts").get().n;
  const same = db.prepare("select count(*) as n from units_fts f join units u on u.rowid = f.rowid and u.code = f.code").get().n;
  return { n, f, same };
};

test("units_fts per rowid: stesso contenuto indicizzato, stessi risultati e punteggi di kb units e della ricerca FTS del codice di prima, passo per passo", () => {
  const legacy = openDb(":memory:"), now = openDb(":memory:");
  for (const [i, step] of STEPS.entries()) {
    const list = step();
    legacyUpsert(legacy, list);
    upsertUnits(now, list);
    if (i === 0) for (const db of [legacy, now]) linkSubjectUnits(db, "C.ACME.P2P.FLW.0001", [`U.${docIdToken(A)}.0012`, `U.${docIdToken(B)}.0031`]);
    const a = view(legacy), b = view(now);
    assert.deepEqual(b.fts, a.fts, `passo ${i}: contenuto di units_fts`);
    assert.deepEqual(b.unitsRows, a.unitsRows, `passo ${i}: tabella units`);
    assert.deepEqual(b.search, a.search, `passo ${i}: risultati di ricerca`);
    assert.ok(a.search.some((r) => r.length > 0), "il confronto non è fra risultati vuoti");
  }
});

test("units_fts allineata a units: ogni riga FTS ha il rowid della sua unità, una sola per codice, anche dopo riscritture e nuove versioni", () => {
  const db = openDb(":memory:");
  for (const [i, step] of STEPS.entries()) {
    upsertUnits(db, step());
    const { n, f, same } = aligned(db);
    assert.equal(f, n, `passo ${i}: una riga FTS per unità`);
    assert.equal(same, n, `passo ${i}: rowid FTS = rowid di units`);
  }
});

test("DB scritto dal codice di prima (rowid FTS disallineati dalle riscritture): il nuovo codice si riallinea da sé, senza doppioni, con gli stessi risultati", () => {
  const legacy = openDb(":memory:"), mixed = openDb(":memory:");
  for (const db of [legacy, mixed]) linkSubjectUnits(db, "C.ACME.P2P.FLW.0001", [`U.${docIdToken(A)}.0012`]);
  STEPS.forEach((step, i) => {
    const list = step();
    legacyUpsert(legacy, list);
    if (i < 3) legacyUpsert(mixed, list); else upsertUnits(mixed, list);
    if (i === 2) {
      const { n, same } = aligned(mixed);
      assert.ok(same < n, `le riscritture del codice di prima disallineano i rowid (${same}/${n}): il caso è davvero quello da riallineare`);
    }
  });
  const a = view(legacy), b = view(mixed);
  assert.deepEqual(b.fts, a.fts);
  assert.deepEqual(b.search, a.search);
  const { n, f, same } = aligned(mixed);
  assert.equal(f, n);
  assert.equal(same, n);
});

test("riallineamento: una riscrittura del codice di prima dopo il nuovo (versione precedente del plugin sullo stesso DB) non lascia righe sbagliate né doppioni", () => {
  const db = openDb(":memory:"), ref = openDb(":memory:");
  const s0 = [...makeUnits(A, 1, 30, 11), ...makeUnits(B, 1, 30, 12)];
  upsertUnits(db, s0); legacyUpsert(ref, s0);
  // versione precedente: riscrive due unità (righe FTS spostate in fondo, rowid fuori posto)
  const s1 = makeUnits(A, 3, 2, 13);
  legacyUpsert(db, s1); legacyUpsert(ref, s1);
  // di nuovo il nuovo codice: un'unità nuova (il suo rowid cade su una riga FTS altrui) e la riscrittura di una delle due
  const s2 = [...makeUnits(C, 1, 3, 14), ...makeUnits(A, 4, 1, 15)];
  upsertUnits(db, s2); legacyUpsert(ref, s2);
  assert.deepEqual(view(db).fts, view(ref).fts);
  assert.deepEqual(view(db).search, view(ref).search);
  const { n, f, same } = aligned(db);
  assert.deepEqual([f, same], [n, n]);
  // realignFts è idempotente
  realignFts(db);
  assert.deepEqual(view(db).fts, view(ref).fts);
});
