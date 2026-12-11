// Revisione di sicurezza del punto aperto 1 (pa-2, 11/12/2026): il riconoscimento dell'indice del DOCX deve restare
// lineare su un documento preparato.
//  1. MANUAL_TOC_ENTRY (voce d'indice scritta a mano) era applicata a tutto il paragrafo: una fila di 200k puntini senza
//     numero finale costava O(n²) passi di backtracking (decine di secondi). Ora si guarda solo la coda del paragrafo e un
//     paragrafo lungo non è mai una voce d'indice.
//  2. tocFieldParagraphs copiava per ogni paragrafo lo stack dei campi aperti (new Set(stack.filter(...))): con molti
//     `begin` senza chiusura il costo era O(campi × paragrafi). Ora una pila dei soli campi TOC aperti e al più tre
//     riferimenti per paragrafo, con un tetto alla profondità e al numero dei campi: oltre il tetto il riconoscimento per
//     campo si disattiva con un avviso. Il prossimo paragrafo non vuoto si calcola con un solo passaggio all'indietro.
// Il parser gira in un processo figlio con un tempo massimo: prima della correzione il figlio non finiva in tempo.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { makeZip } from "../helpers/zip-write.mjs";

const PARSER = new URL("../../scripts/ingest/parse-docx.mjs", import.meta.url).href;
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const p = (inner) => `<w:p>${inner}</w:p>`;
const t = (s) => `<w:r><w:t xml:space="preserve">${s}</w:t></w:r>`;
const docx = (body) => makeZip([{ name: "word/document.xml", data: `<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body>${body}</w:body></w:document>` }]);

// esegue parseDocx in un figlio; restituisce { ms, doc } o fallisce se supera il tempo massimo
function parseInChild(buf, timeoutMs) {
  const dir = mkdtempSync(join(tmpdir(), "jvc-docx-lim-"));
  const file = join(dir, "x.docx");
  writeFileSync(file, buf);
  const code = `import { parseDocx } from ${JSON.stringify(PARSER)}; import { readFileSync } from "node:fs";
const t0 = performance.now(); const d = parseDocx(readFileSync(process.argv[1]), { id: "lim" });
process.stdout.write(JSON.stringify({ ms: performance.now() - t0, warnings: d.warnings, toc: d.meta.toc ?? null, paragraphs: d.sections.flatMap((s) => s.paragraphs) }));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code, file], { encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.error?.code, undefined, `il parser non ha finito entro ${timeoutMs} ms (${r.error?.code})`);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("una fila di 200k puntini senza numero di pagina dopo «Sommario»: niente backtracking quadratico, il paragrafo non è una voce", () => {
  const dots = ".".repeat(200_000);
  const under = "_".repeat(200_000);
  const body = p(t("Sommario")) + p(t(dots)) + p(t("Testo dopo i puntini.")) + p(t("Indice")) + p(t(under)) + p(t("Fine."));
  const r = parseInChild(docx(body), 8000);
  assert.ok(r.ms < 3000, `${Math.round(r.ms)} ms`);
  assert.equal(r.toc, null, "nessuna voce d'indice riconosciuta");
  assert.ok(r.paragraphs.includes("Testo dopo i puntini."));
  // una voce scritta a mano normale resta riconosciuta (coda del paragrafo)
  const ok = parseInChild(docx(p(t("Sommario")) + p(t(`Introduzione ${".".repeat(60)} 3`)) + p(t(`Procedura ${".".repeat(60)} 4`)) + p(t("Corpo del documento."))), 8000);
  assert.deepEqual(ok.toc, [`Introduzione ${".".repeat(60)} 3`, `Procedura ${".".repeat(60)} 4`]);
});

test("30k campi begin senza chiusura e paragrafi vuoti: tempo lineare, riconoscimento per campo disattivato con un avviso", () => {
  const parts = [];
  for (let i = 0; i < 30_000; i++) parts.push(p(`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \\o </w:instrText></w:r>${i % 3 ? "" : t(`Riga ${i}`)}`));
  for (let i = 0; i < 20_000; i++) parts.push(p(i % 1000 ? "" : t("Sommario")));
  parts.push(p(t("Ultimo paragrafo.")));
  const r = parseInChild(docx(parts.join("")), 15000);
  assert.ok(r.ms < 6000, `${Math.round(r.ms)} ms`);
  assert.ok(r.warnings.some((w) => /campi del documento oltre il limite/.test(w)), JSON.stringify(r.warnings));
  assert.ok(r.paragraphs.includes("Riga 0") && r.paragraphs.includes("Ultimo paragrafo."), "il contenuto resta");
});
