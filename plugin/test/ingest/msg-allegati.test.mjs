// Punto 8b del piano velocità/stabilità (perf-4): gli allegati delle e-mail Outlook .msg erano solo elencati per nome
// (parse-msg). Sintomo su ENEL: «Mapping Classe di interpello e SEDI.msg» ha il corpo vuoto e solo due xlsx allegati, che
// non entravano nella conoscenza. Ora i binari degli allegati (PidTagAttachDataBinary, __substg1.0_37010102) e i messaggi
// incorporati (storage __substg1.0_3701000D) diventano documenti figli, letti dagli stessi parser: riferimento al padre
// nell'inventario, limite di profondità, tetti di dimensione, duplicati per impronta, fallimenti tracciati.
// Fixture sintetiche (nessun dato reale).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import YAML from "yaml";
import { makeCfb, u16 } from "../helpers/cfb-write.mjs";
import { makeZip } from "../helpers/zip-write.mjs";
import { harvest } from "../../scripts/ingest/harvest.mjs";
import { ingestFolder } from "../../scripts/ingest/ingest.mjs";
import { msgAttachments } from "../../scripts/ingest/parse-msg.mjs";

const tmp = (p) => mkdtempSync(join(tmpdir(), p));

function xlsx(sheetName, rows) {
  const cell = (v, r, c) => `<c r="${String.fromCharCode(65 + c)}${r}" t="inlineStr"><is><t>${v}</t></is></c>`;
  const sheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows.map((row, i) => `<row r="${i + 1}">${row.map((v, c) => cell(v, i + 1, c)).join("")}</row>`).join("")}</sheetData></worksheet>`;
  return makeZip([
    { name: "xl/workbook.xml", data: `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>` },
    { name: "xl/worksheets/sheet1.xml", data: sheet },
  ]);
}
// __properties_version1.0: 32 byte d'intestazione nel messaggio, 24 in un messaggio incorporato, 8 in un allegato
function props(header, list) {
  const b = Buffer.alloc(header + list.length * 16);
  list.forEach(([id, type, value], i) => { const o = header + i * 16; b.writeUInt16LE(type, o); b.writeUInt16LE(id, o + 2); b.writeUInt32LE(6, o + 4); b.writeUInt32LE(value, o + 8); });
  return b;
}
const fileAttach = (name, data) => ({ "__substg1.0_3707001F": u16(name), "__substg1.0_37010102": data, "__properties_version1.0": props(8, [[0x3705, 0x0003, 1]]) });
function message({ subject, body = "", attachments = [], header = 32 }) {
  const t = {
    "__substg1.0_001A001F": u16("IPM.Note"), "__substg1.0_0037001F": u16(subject), "__substg1.0_0C1A001F": u16("Giulio Bianchi"),
    "__substg1.0_5D01001F": u16("giulio.bianchi@example.invalid"), "__substg1.0_1000001F": u16(body), "__properties_version1.0": props(header, [[0x3fde, 0x0003, 1252]]),
  };
  attachments.forEach((a, i) => { t[`__attach_version1.0_#${String(i).padStart(8, "0")}`] = a; });
  return t;
}
const CI = xlsx("CI", [["Classe", "Descrizione"], ["A01", "Classe di interpello lavori"], ["B02", "Classe di interpello servizi"]]);
const SEDI = xlsx("SEDI", [["Sede", "Città"], ["S1", "Roma"], ["S2", "Milano"]]);

test(".msg con corpo vuoto e solo allegati: gli xlsx diventano documenti figli (padre nell'inventario), il duplicato di un file della cartella resta residuo", () => {
  const src = tmp("p4-msg-");
  // il file sciolto viene prima nell'ordine della cartella: l'allegato identico è il duplicato
  writeFileSync(join(src, "A_DE_CI.xlsx"), CI);
  writeFileSync(join(src, "Mapping classi.msg"), makeCfb(message({ subject: "Mapping classi", body: "\r\n", attachments: [fileAttach("DE_CI.xlsx", CI), fileAttach("DE_SEDI.xlsx", SEDI)] })));
  const ws = tmp("p4-msg-ws-");
  const r = ingestFolder(src, { root: ws, customer: "ENEL", scope: "XSC", today: "2026-12-10" });
  assert.equal(r.documents.errors, 0, JSON.stringify(r.errors));
  const man = JSON.parse(readFileSync(join(ws, "customers", "ENEL", "_inbox", "XSC", "parsed", "_manifest.json"), "utf8")).files;
  const kids = man.filter((m) => m.parent === "Mapping classi.msg");
  assert.deepEqual(kids.map((k) => k.path), ["Mapping classi.msg/DE_CI.xlsx", "Mapping classi.msg/DE_SEDI.xlsx"]);
  assert.ok(kids.every((k) => k.depth === 1 && k.attachment?.name));
  const [ci, sedi] = kids;
  assert.equal(ci.status, "residue");
  assert.equal(ci.residue.class, "duplicate");
  assert.equal(ci.duplicate_of, "A_DE_CI.xlsx");
  assert.equal(sedi.status, "parsed");
  assert.equal(sedi.format, "xlsx");
  // il figlio è un documento come gli altri: profilo DOC, unità, sorgente con il percorso dell'allegato
  const d = r.docs.find((x) => x.source === "Mapping classi.msg/DE_SEDI.xlsx");
  assert.ok(d, JSON.stringify(r.docs.map((x) => x.source)));
  assert.ok(d.units >= 1);
  const prof = YAML.parse(readFileSync(join(ws, "customers", "ENEL", "_inbox", "XSC", "profiles", `${d.code.replace(/[^A-Za-z0-9._-]+/g, "_")}.yaml`), "utf8"));
  assert.equal(prof.source.path, "Mapping classi.msg/DE_SEDI.xlsx");
  // il messaggio padre resta un documento e continua a elencare gli allegati per nome
  const parent = r.docs.find((x) => x.source === "Mapping classi.msg");
  assert.equal(parent.format, "msg");
  assert.equal(r.files.total, 4, JSON.stringify(r.files));
});

test("messaggio incorporato (allegato .msg): letto come e-mail figlia con i suoi allegati (profondità 2); limite di profondità, allegato senza dati, corrotto o oltre il tetto ⇒ residuo tracciato", () => {
  const inner = message({ subject: "Richiesta originale", body: "Il campo Sede è obbligatorio per le classi di servizi.", header: 24, attachments: [fileAttach("SEDI.xlsx", SEDI)] });
  const outer = message({
    subject: "I: Richiesta originale", body: "Vedi sotto.",
    attachments: [
      { "__substg1.0_3001001F": u16("Richiesta originale"), "__substg1.0_3701000D": inner, "__properties_version1.0": props(8, [[0x3705, 0x0003, 5]]) },
      { "__substg1.0_3707001F": u16("collegamento.url"), "__properties_version1.0": props(8, [[0x3705, 0x0003, 7]]) },
      fileAttach("rotto.xlsx", Buffer.from("PK\u0003\u0004 non un archivio")),
      fileAttach("grande.xlsx", CI),
    ],
  });
  const buf = makeCfb(outer);
  const list = msgAttachments(buf);
  assert.deepEqual(list.map((a) => a.kind), ["message", "other", "file", "file"]);
  assert.match(list[0].name, /Richiesta originale\.msg$/);
  const src = tmp("p4-emb-");
  writeFileSync(join(src, "Inoltro.msg"), buf);
  const h = harvest(src, { root: tmp("p4-emb-ws-"), customer: "ENEL", scope: "XSC", attachLimits: { maxBytes: CI.length - 1 } });
  const byPath = new Map(h.manifest.map((m) => [m.path, m]));
  const emb = byPath.get("Inoltro.msg/Richiesta originale.msg");
  assert.equal(emb?.status, "parsed", JSON.stringify(h.manifest.map((m) => [m.path, m.status, m.residue?.reason])));
  assert.equal(emb.format, "msg");
  assert.equal(emb.depth, 1);
  const embDoc = h.docs.find((x) => x.meta.source === "Inoltro.msg/Richiesta originale.msg");
  assert.equal(embDoc.title, "Richiesta originale");
  assert.match(embDoc.sections[0].paragraphs.join(" "), /Sede è obbligatorio/);
  assert.notEqual(embDoc.meta.sha256, h.manifest[0].sha256, "impronta del messaggio incorporato, non del file che lo contiene");
  const deep = byPath.get("Inoltro.msg/Richiesta originale.msg/SEDI.xlsx");
  assert.equal(deep?.status, "parsed");
  assert.equal(deep.depth, 2);
  assert.equal(deep.parent, "Inoltro.msg/Richiesta originale.msg");
  assert.equal(byPath.get("Inoltro.msg/collegamento.url")?.status, "residue");
  assert.match(byPath.get("Inoltro.msg/collegamento.url").residue.reason, /allegato/);
  const broken = byPath.get("Inoltro.msg/rotto.xlsx");
  assert.equal(broken.status, "residue");
  assert.equal(broken.parser_error, undefined, "un allegato illeggibile è un residuo con motivo, non un difetto del parser");
  assert.match(byPath.get("Inoltro.msg/grande.xlsx").residue.reason, /oltre il limite/);
  // profondità 1: il messaggio incorporato si legge, i suoi allegati no (residuo con motivo)
  const h1 = harvest(src, { root: tmp("p4-emb-ws1-"), customer: "ENEL", scope: "XSC", attachLimits: { maxDepth: 1 } });
  const d1 = h1.manifest.find((m) => m.path === "Inoltro.msg/Richiesta originale.msg/SEDI.xlsx");
  assert.equal(d1.status, "residue");
  assert.match(d1.residue.reason, /profondità/);
});
