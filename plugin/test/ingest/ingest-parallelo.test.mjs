// Punto 7 del piano velocità/stabilità (perf-4): ingestione T0 con un pool di worker_threads (--jobs N). La lettura dei
// file (parser, allegati dei .msg, redazione del documento normalizzato) gira nei worker; l'accettazione in ordine, i
// codici DOC, le unità, il profilo e le scritture restano nel thread principale, nello stesso ordine della lettura in
// serie. Requisiti: uscite identiche byte per byte a --jobs 1 (salvo ore e durate), un worker che cade o va oltre il
// tempo su un file lo lascia nel residuo tracciato e gli altri proseguono (worker sostituito), segreti della redazione
// presenti in ogni worker. Fixture sintetiche (nessun dato reale).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, mkdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir, availableParallelism, totalmem } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { makeCfb, u16 } from "../helpers/cfb-write.mjs";
import { makeZip } from "../helpers/zip-write.mjs";
import { ingestFolder, ingestFolderAsync, defaultJobs, JOBS_CAP } from "../../scripts/ingest/ingest.mjs";
import { harvest, harvestAsync, oomRetryAllowed } from "../../scripts/ingest/harvest.mjs";

const tmp = (p) => mkdtempSync(join(tmpdir(), p));
// un valore che solo la variabile d'ambiente rende segreto (nessun motivo riconoscibile da un'espressione regolare)
const SECRET = "BluMarinoFiordaliso";

function xlsx(sheetName, rows) {
  const cell = (v, r, c) => `<c r="${String.fromCharCode(65 + c)}${r}" t="inlineStr"><is><t>${v}</t></is></c>`;
  const sheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows.map((row, i) => `<row r="${i + 1}">${row.map((v, c) => cell(v, i + 1, c)).join("")}</row>`).join("")}</sheetData></worksheet>`;
  return makeZip([
    { name: "xl/workbook.xml", data: `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>` },
    { name: "xl/worksheets/sheet1.xml", data: sheet },
  ]);
}
function props(header, list) {
  const b = Buffer.alloc(header + list.length * 16);
  list.forEach(([id, type, value], i) => { const o = header + i * 16; b.writeUInt16LE(type, o); b.writeUInt16LE(id, o + 2); b.writeUInt32LE(6, o + 4); b.writeUInt32LE(value, o + 8); });
  return b;
}
const fileAttach = (name, data) => ({ "__substg1.0_3707001F": u16(name), "__substg1.0_37010102": data, "__properties_version1.0": props(8, [[0x3705, 0x0003, 1]]) });
const FIELDS = xlsx("Campi", [["Nome campo", "Tipo", "Obbligatorio", "Descrizione"], ["CODICE_FORNITORE", "Testo", "Sì", "Codice del fornitore"], ["DATA_QUALIFICA", "Data", "No", "Data di qualifica"], ["CLASSE", "Lista", "Sì", "Classe merceologica"]]);
const SEDI = xlsx("Sedi", [["Sede", "Città"], ["S1", "Roma"], ["S2", "Milano"]]);

// cartella con formati diversi, duplicati, versioni nella stessa cartella, allegati di un .msg, file vuoto e sconosciuto
function corpus() {
  const src = tmp("p4-par-");
  mkdirSync(join(src, "sub"));
  writeFileSync(join(src, "a-nota.txt"), `Nota di progetto\n\nIl fornitore va qualificato prima dell'ordine. Contatto: mario.rossi@example.invalid\nIl magazzino di prova si chiama ${SECRET}.\n`);
  writeFileSync(join(src, "copia-nota.txt"), readFileSync(join(src, "a-nota.txt")));
  writeFileSync(join(src, "Specifica v1.txt"), "Specifica\n\nIl campo Classe è obbligatorio.\n\nIl campo Sede è facoltativo.\n");
  writeFileSync(join(src, "Specifica v2.txt"), "Specifica\n\nIl campo Classe è obbligatorio.\n\nIl campo Sede è obbligatorio dal rilascio 26.1.\n");
  writeFileSync(join(src, "campi.xlsx"), FIELDS);
  writeFileSync(join(src, "elenco.csv"), "codice;descrizione\nA01;Lavori\nB02;Servizi\n");
  writeFileSync(join(src, "pagina.html"), "<html><body><h1>Guida</h1><p>Aprire la scheda Fornitore.</p><ol><li>Fare clic su Salva.</li></ol></body></html>");
  writeFileSync(join(src, "vuoto.txt"), "");
  writeFileSync(join(src, "strano.bin"), Buffer.from([0, 1, 2, 3, 0, 0, 7, 8]));
  writeFileSync(join(src, "sub", "manuale.md"), "# Manuale\n\n## Qualifica\n\n1. Aprire il fornitore.\n2. Fare clic su Qualifica.\n");
  const msg = { "__substg1.0_001A001F": u16("IPM.Note"), "__substg1.0_0037001F": u16("Tabelle"), "__substg1.0_0C1A001F": u16("Giulio Bianchi"), "__substg1.0_1000001F": u16("In allegato le tabelle."),
    "__properties_version1.0": props(32, [[0x3fde, 0x0003, 1252]]), "__attach_version1.0_#00000000": fileAttach("campi.xlsx", FIELDS), "__attach_version1.0_#00000001": fileAttach("sedi.xlsx", SEDI) };
  writeFileSync(join(src, "sub", "tabelle.msg"), makeCfb(msg));
  return src;
}

// tutti i file del workspace (testo con ore e durate normalizzate) e le tabelle del DB (colonne *_at escluse)
const TS = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
function snapshot(ws) {
  const files = {};
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (!/knowledge\.db/.test(e.name)) files[relative(ws, p).replace(/\\/g, "/")] = readFileSync(p, "utf8").replace(TS, "<ora>").replace(/"ms":\s*\d+/g, '"ms":0').replace(/\bms: \d+/g, "ms: 0").replace(/^root: .*$/m, "root: <workspace>");
    }
  };
  walk(ws);
  const dbFile = Object.keys(files).length ? findDb(ws) : null;
  const tables = {};
  if (dbFile) {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    for (const { name } of db.prepare("select name from sqlite_master where type='table' and name not like 'sqlite_%' and name not like '%fts_%' order by name").all()) {
      // colonne *_at (ore) escluse; i percorsi assoluti del workspace (doc_profiles.path) relativi
      tables[name] = db.prepare(`select * from "${name}"`).all().map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => !/_at$/.test(k))
        .map(([k, v]) => [k, typeof v === "string" ? v.split(ws).join("<workspace>") : v])))).sort();
    }
    db.close();
  }
  return { files, tables };
}
function findDb(ws) {
  const stack = [ws];
  while (stack.length) {
    const d = stack.pop();
    for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) stack.push(p); else if (e.name === "knowledge.db") return p; }
  }
  return null;
}
const strip = (r) => JSON.parse(JSON.stringify(r).replace(TS, "<ora>").replace(/"ms":\d+/g, '"ms":0'));

test("il tempo massimo di un file non comprende l'avvio del worker: validatore del documento normalizzato (Ajv, ~0,5-1 s) pronto prima del primo file", async () => {
  const src = tmp("p4-par-warm-");
  for (let i = 0; i < 6; i++) writeFileSync(join(src, `nota-${i}.txt`), `Nota ${i}\n\nIl fornitore ${i} va qualificato prima dell'ordine.\n`);
  const files = [];
  // 250 ms: molte volte la lettura di un .txt minimo (pochi ms), meno del caricamento di Ajv e dello schema
  const r = await harvestAsync(src, { root: tmp("p4-par-warm-ws-"), customer: "ACME", scope: "XSC", jobs: 2, docTimeoutMs: 250, onFile: (f) => files.push(f) });
  assert.deepEqual(files.filter((f) => f.status !== "parsed").map((f) => [f.path, f.residue?.reason]), []);
  assert.equal(r.stats.parsed, 6);
});

test("molti duplicati grandi: buffer dei duplicati certi non trattenuti, voci in attesa sotto il tetto (finestra × 4), uscite identiche alla lettura in serie", async () => {
  const src = tmp("p4-par-dup-");
  const para = (i) => `Paragrafo ${i}: il fornitore va qualificato prima dell'ordine e la classe merceologica è obbligatoria.\n\n`;
  const big = Buffer.from(Array.from({ length: 2600 }, (_, i) => para(i)).join(""));   // ~260 KB
  writeFileSync(join(src, "base.txt"), big);
  for (let i = 0; i < 60; i++) {
    writeFileSync(join(src, `dup-${String(i).padStart(2, "0")}.txt`), big);
    if (i % 10 === 0) writeFileSync(join(src, `dup-${String(i).padStart(2, "0")}-unico.txt`), `Nota ${i}\n\nTesto diverso numero ${i}.\n`);
  }
  const opts = { customer: "ACME", scope: "XSC" };
  const ws1 = tmp("p4-par-dup-ws1-"), ws2 = tmp("p4-par-dup-ws2-");
  const a = harvest(src, { ...opts, root: ws1 });
  const probe = {};
  const jobs = 2, window = jobs * 2;
  const b = await harvestAsync(src, { ...opts, root: ws2, jobs, _probe: probe });
  assert.equal(a.manifest.filter((m) => m.residue?.class === "duplicate").length, 60);
  assert.deepEqual(strip(b.manifest), strip(a.manifest));
  assert.deepEqual(b.stats, a.stats);
  const s1 = snapshot(ws1), s2 = snapshot(ws2);
  assert.deepEqual(s2, s1);
  assert.ok(probe.maxPending <= window * 4, `voci in attesa ${probe.maxPending} oltre ${window * 4}`);
  // trattenuti solo i file affidati ai worker (al più la finestra), mai i 60 duplicati
  assert.ok(probe.maxHeldBytes <= window * big.length, `byte trattenuti ${probe.maxHeldBytes} oltre ${window * big.length}`);
});

test("--jobs N: stesse uscite di --jobs 1 byte per byte (file del workspace, tabelle del DB, riepilogo), stessi codici DOC e stesso ordine", async () => {
  const src = corpus();
  const opts = { customer: "ACME", scope: "XSC", today: "2026-12-10" };
  const seqDocs = [], parDocs = [], seqFiles = [], parFiles = [];
  const ws1 = tmp("p4-par-ws1-"), ws2 = tmp("p4-par-ws2-");
  const a = ingestFolder(src, { ...opts, root: ws1, onDoc: (d) => seqDocs.push(d.code) });
  const b = await ingestFolderAsync(src, { ...opts, root: ws2, jobs: 3, onDoc: (d) => parDocs.push(d.code), onFile: (f) => parFiles.push(f.path) });
  await ingestFolderAsync(src, { ...opts, root: tmp("p4-par-ws3-"), jobs: 1, onFile: (f) => seqFiles.push(f.path) });
  assert.equal(a.documents.errors, 0, JSON.stringify(a.errors));
  assert.ok(a.documents.profiled >= 9, `documenti ${a.documents.profiled}`);
  assert.deepEqual(parDocs, seqDocs, "stessi codici DOC nello stesso ordine");
  assert.deepEqual(parFiles, seqFiles, "stesso ordine dei file (onFile)");
  assert.deepEqual(strip({ ...b, root: null }), strip({ ...a, root: null }));
  const s1 = snapshot(ws1), s2 = snapshot(ws2);
  assert.deepEqual(Object.keys(s2.files).sort(), Object.keys(s1.files).sort());
  for (const k of Object.keys(s1.files)) assert.equal(s2.files[k], s1.files[k], `file ${k}`);
  assert.deepEqual(s2.tables, s1.tables);
  // la versione nella stessa cartella e gli allegati del .msg ci sono davvero (il confronto non è fra due vuoti)
  assert.ok(seqDocs.some((c) => /\.v2$/.test(c)), JSON.stringify(seqDocs));
  assert.ok(a.docs.some((d) => d.source === "sub/tabelle.msg/sedi.xlsx"));
});

test("worker che cade o va oltre il tempo su un file: quel file è residuo tracciato (worker_error); memoria esaurita: riletto in serie; gli altri proseguono con un worker nuovo", async () => {
  const src = corpus();
  writeFileSync(join(src, "cade.txt"), "testo qualunque 1");
  writeFileSync(join(src, "lento.txt"), "testo qualunque 2");
  writeFileSync(join(src, "pesante.txt"), "Nota pesante\n\nIl contratto quadro va approvato dal responsabile acquisti.\n");
  const ws = tmp("p4-par-ko-");
  const files = [];
  // heap dei worker ridotto (il guasto «pesante» lo esaurisce presto) ma con margine per i file veri della cartella
  const r = await ingestFolderAsync(src, { root: ws, customer: "ACME", scope: "XSC", today: "2026-12-10", jobs: 2, docTimeoutMs: 1500, workerHeapMb: 160,
    onFile: (f) => files.push(f), _fault: { crash: "^cade\\.txt$", hang: "^lento\\.txt$", oom: "^pesante\\.txt$" } });
  const by = new Map(files.map((f) => [f.path, f]));
  for (const [name, re] of [["cade.txt", /worker/], ["lento.txt", /oltre 2 s|oltre 1,5 s|tempo/]]) {
    const f = by.get(name);
    assert.equal(f?.status, "residue", `${name}: ${JSON.stringify(f)}`);
    assert.equal(f.worker_error, true);
    assert.match(f.residue.reason, re, f.residue.reason);
  }
  // pa-1, punto 3: memoria esaurita nel worker ⇒ riletto una volta nel thread principale, letto come in serie
  const heavy = by.get("pesante.txt");
  assert.equal(heavy?.status, "parsed", JSON.stringify(heavy));
  assert.equal(heavy.worker_retry, "oom");
  assert.equal(heavy.worker_error, undefined);
  // gli altri file sono stati letti e ingeriti come senza guasti (più il file riletto)
  const clean = ingestFolder(corpus(), { root: tmp("p4-par-ok-"), customer: "ACME", scope: "XSC", today: "2026-12-10" });
  assert.equal(r.documents.profiled, clean.documents.profiled + 1, JSON.stringify(files.map((f) => [f.path, f.status, f.residue?.reason])));
  assert.equal(r.documents.errors, 0);
  assert.equal(r.files.total, clean.files.total + 3);
  const man = JSON.parse(readFileSync(join(ws, "customers", "ACME", "_inbox", "XSC", "parsed", "_manifest.json"), "utf8"));
  assert.equal(man.files.filter((m) => m.worker_error).length, 2);
  assert.deepEqual(man.files.filter((m) => m.worker_retry).map((m) => m.path), ["pesante.txt"]);
});

test("memoria esaurita nel worker (parser forzato oltre un heap piccolo): il file riletto nel thread principale ha lo stesso esito della lettura in serie; senza heap libero nel processo principale resta residuo con il motivo", async () => {
  const src = corpus();
  writeFileSync(join(src, "pesante.txt"), "Nota pesante\n\nIl contratto quadro va approvato dal responsabile acquisti.\n");
  const opts = { customer: "ACME", scope: "XSC" };
  const ws1 = tmp("p4-par-oom-ws1-"), ws2 = tmp("p4-par-oom-ws2-");
  const a = harvest(src, { ...opts, root: ws1 });
  const b = await harvestAsync(src, { ...opts, root: ws2, jobs: 2, workerHeapMb: 160, _fault: { oom: "^pesante\\.txt$" } });
  const retried = b.manifest.find((m) => m.path === "pesante.txt");
  assert.equal(retried.worker_retry, "oom");
  // lo stesso manifesto della lettura in serie (salvo il marcatore della rilettura) e gli stessi file nel workspace
  assert.deepEqual(strip(b.manifest.map(({ worker_retry, ...m }) => m)), strip(a.manifest));
  assert.deepEqual(snapshot(ws2).files["customers/ACME/_inbox/XSC/parsed/" + retried.doc_id + ".json"], snapshot(ws1).files["customers/ACME/_inbox/XSC/parsed/" + retried.doc_id + ".json"]);
  // processo principale senza più heap libero di quello del worker: nessuna rilettura (cadrebbe tutto il processo)
  const files = [];
  const c = await harvestAsync(src, { ...opts, root: tmp("p4-par-oom-ws3-"), jobs: 2, workerHeapMb: 160, onFile: (f) => files.push(f),
    _fault: { oom: "^pesante\\.txt$" }, _heapStats: { heap_size_limit: 200 * 1048576, used_heap_size: 150 * 1048576 } });
  const f = files.find((x) => x.path === "pesante.txt");
  assert.equal(f.status, "residue");
  assert.equal(f.worker_error, true);
  assert.match(f.residue.reason, /memoria esaurita/);
  assert.match(f.residue.reason, /non riletto in serie: 50 MB di heap liberi/);
  assert.equal(c.stats.parsed, a.stats.parsed - 1);
  // oomRetry: false ⇒ residuo come prima
  const d = await harvestAsync(src, { ...opts, root: tmp("p4-par-oom-ws4-"), jobs: 2, workerHeapMb: 160, oomRetry: false, _fault: { oom: "^pesante\\.txt$" } });
  assert.equal(d.manifest.find((m) => m.path === "pesante.txt").status, "residue");
});

test("oomRetryAllowed: rilettura solo se l'heap libero del processo principale supera quello del worker", () => {
  const mb = 1048576;
  assert.deepEqual(oomRetryAllowed(2048, { heap_size_limit: 4288 * mb, used_heap_size: 500 * mb }), { ok: true, freeMb: 3788 });
  assert.deepEqual(oomRetryAllowed(2048, { heap_size_limit: 2048 * mb, used_heap_size: 100 * mb }), { ok: false, freeMb: 1948 });
  assert.equal(typeof oomRetryAllowed(64).ok, "boolean");
});

// pa-1, punto 2: oltre 3 worker la lettura non accelera (il lavoro in ordine nel processo principale fa da collo di
// bottiglia), la memoria sì (fino a 2 GB di heap per worker): tetto JOBS_CAP = 4 al default
test("default di --jobs: core − 1, al più memoria totale / 2 GB − 1, al più 4; almeno 1", () => {
  const GB = 1024 ** 3;
  assert.equal(JOBS_CAP, 4);
  assert.equal(defaultJobs({ cores: 14, mem: 15.5 * GB }), 4, "14 core e 15,5 GB: prima 6");
  assert.equal(defaultJobs({ cores: 64, mem: 512 * GB }), 4);
  assert.equal(defaultJobs({ cores: 4, mem: 32 * GB }), 3, "core − 1");
  assert.equal(defaultJobs({ cores: 16, mem: 7 * GB }), 2, "memoria totale / 2 GB − 1");
  assert.equal(defaultJobs({ cores: 1, mem: 64 * GB }), 1);
  assert.equal(defaultJobs({ cores: 8, mem: 2 * GB }), 1);
  assert.equal(defaultJobs(), Math.max(1, Math.min(availableParallelism() - 1, Math.floor(totalmem() / (2 * GB)) - 1, 4)));
});

test("segreti della redazione presenti in ogni worker: il valore di una variabile da segreto è mascherato nel documento normalizzato e nelle unità anche con --jobs N", async () => {
  const prev = process.env.JVC_TEST_API_TOKEN;
  process.env.JVC_TEST_API_TOKEN = SECRET;
  try {
    const src = corpus();
    const ws = tmp("p4-par-sec-");
    await ingestFolderAsync(src, { root: ws, customer: "ACME", scope: "XSC", today: "2026-12-10", jobs: 2 });
    const all = Object.values(snapshot(ws).files).join("\n");
    assert.ok(!all.includes(SECRET), "segreto in chiaro nel workspace");
    const parsedDir = join(ws, "customers", "ACME", "_inbox", "XSC", "parsed");
    const nota = readdirSync(parsedDir).find((f) => /^a-nota/.test(f));
    assert.ok(nota && statSync(join(parsedDir, nota)).size > 0);
    assert.match(readFileSync(join(parsedDir, nota), "utf8"), /segreto/);
  } finally { if (prev === undefined) delete process.env.JVC_TEST_API_TOKEN; else process.env.JVC_TEST_API_TOKEN = prev; }
});
