// 10/12/2026 (ciclo 1 di bug fixing, secondo giro: ingestione e digestione end-to-end su 13 documenti ENEL reali, T0 →
// T1 → T2 → ammissione → reindex → find). Un test per difetto, con dati sintetici equivalenti (nessun contenuto del cliente).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, cpSync, utimesSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import YAML from "yaml";
import { makeCfb, u16 } from "../helpers/cfb-write.mjs";
import { redactText } from "../../scripts/chrome/redact.mjs";
import { makeUnitRedactor } from "../../scripts/ingest/redact.mjs";
import { htmlToText, parseEmail } from "../../scripts/ingest/parse-email.mjs";
import { parseHtml } from "../../scripts/ingest/parse-text.mjs";
import { harvest, detectFormat } from "../../scripts/ingest/harvest.mjs";
import { ingestFolder } from "../../scripts/ingest/ingest.mjs";
import { detectKind } from "../../scripts/ingest/profile-doc.mjs";
import { backcheck } from "../../scripts/kb/backcheck.mjs";
import { planSubject } from "../../scripts/kb/digest-plan.mjs";
import { openDb } from "../../scripts/kb/db.mjs";
import { reindex } from "../../scripts/kb/reindex.mjs";
import { renderPrompt, parsePromptHeader, validatePrompt } from "../../scripts/admin/agent-prompt.mjs";

const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const PLUGIN = new URL("../../", import.meta.url);
const read = (rel) => readFileSync(new URL(rel, PLUGIN), "utf8");

// ——— 1. redazione: «Basic requirements» non è una credenziale HTTP Basic ———
// Sintomo (ENEL, requisiti di qualifica FETR15 e SPPT22): «Basic requirements for the qualification» diventava
// «Basic [segreto] for the qualification» nelle unità, nei grezzi e nel documento normalizzato.
test("redazione: «Basic requirements», «Token holders», «RuleType Basic» restano testo; le credenziali vere (e ogni valore dopo Bearer) restano mascherate", () => {
  for (const prose of ["Basic requirements for the qualification of suppliers", "Basic qualification requirements technical", "Basic Requirements", "Token holders and token owners", "4. Basic requirements for qualification.",
    "DE_DATA_TYPE: RuleType Basic\nDE_DATA_TYPE: RuleType RegEx", "RuleType Basic VALIDATION_RULE_TYPE"]) {   // celle di un foglio ENEL (DE_CI.xlsx)
    const r = redactText(prose, { profile: "standard", env: {} });
    assert.equal(r.text, prose, prose);
    assert.ok(!r.masks.includes("token"), `${prose}: ${r.masks}`);
  }
  for (const [secret, kept] of [["Authorization: Basic dXNlcjpwYXNzd29yZA==", "Authorization: "], ["Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abc", "Bearer"],
    ["Token abc123def456", "Token"], ["Basic QWxhZGRpbjpvcGVu", "Basic"], ["Bearer 0123456789abcdef", "Bearer"], ["Bearer abcdefghijkl", "Bearer"]]) {
    const r = redactText(secret, { profile: "standard", env: {} });
    assert.ok(r.text.includes("[segreto]") || r.text.includes("***"), `${secret} → ${r.text}`);
    assert.ok(r.text.startsWith(kept), r.text);
  }
  const unit = makeUnitRedactor({ profile: "standard", names: [], env: {} })({ id: "U.DOC0001.0001", text: "Basic requirements for the qualification" });
  assert.equal(unit.unit.text, "Basic requirements for the qualification");
});

// ——— 2. entità HTML nominate nelle e-mail e nelle pagine HTML ———
test("e-mail e pagine HTML: le entità nominate (&egrave; &agrave; &rsquo; &euro; …) diventano caratteri", () => {
  const t = htmlToText("<p>Il campo &egrave; obbligatorio, l&rsquo;utente pu&ograve; scegliere &agrave; &laquo;Centro&raquo; &euro; 5 &ndash; fine&hellip;</p>");
  assert.equal(t.trim(), "Il campo è obbligatorio, l’utente può scegliere à «Centro» € 5 – fine…");
  assert.equal(htmlToText("<p>&Egrave; vero &amp; &unknown; &#232;</p>").trim(), "È vero & &unknown; è");
  const doc = parseHtml(Buffer.from("<html><head><title>Guida &ndash; attivit&agrave;</title></head><body><h1>Attivit&agrave;</h1><p>L&rsquo;ordine &egrave; approvato.</p></body></html>"), { id: "h", source: "guida.html" });
  assert.equal(doc.title, "Guida – attività");
  assert.match(JSON.stringify(doc.sections), /L’ordine è approvato/);
  assert.doesNotMatch(JSON.stringify(doc), /&egrave;|&agrave;|&rsquo;|&ndash;/);
});

// ——— 3. file vuoti: residuo con un motivo che dice cosa è successo ———
test("harvest: un file di 0 byte (anche .docx) è residuo «file vuoto (0 byte)», non «formato non riconosciuto»", () => {
  const src = tmp("c1g2-empty-");
  writeFileSync(join(src, "Nuovo Documento di Microsoft Word.docx"), "");
  writeFileSync(join(src, "note.txt"), "");
  const h = harvest(src, { root: tmp("c1g2-empty-ws-"), customer: "ENEL", scope: "XSC" });
  assert.equal(h.manifest.length, 2);
  for (const m of h.manifest) {
    assert.equal(m.status, "residue", JSON.stringify(m));
    assert.equal(m.residue.class, "irrelevant");
    assert.match(m.residue.reason, /file vuoto \(0 byte\)/);
  }
});

// ——— 4. e-mail Outlook .msg (Compound File) ———
// Sintomo: 14 .msg nel corpus ENEL finivano nel residuo «Compound File (Office 97-2003) diverso da una cartella Excel:
// salvarlo in formato Office Open XML» (un .msg non si salva in OOXML), con decisioni datate perse.
const PROPS_HDR = 32;
function propsStream(props) {
  const b = Buffer.alloc(PROPS_HDR + props.length * 16);
  props.forEach(([id, type, value], i) => {
    const off = PROPS_HDR + i * 16;
    b.writeUInt16LE(type, off); b.writeUInt16LE(id, off + 2); b.writeUInt32LE(6, off + 4);
    if (type === 0x0040) b.writeBigUInt64LE(value, off + 8); else b.writeUInt32LE(value, off + 8);
  });
  return b;
}
const filetime = (iso) => BigInt(Date.parse(iso) + 11644473600000) * 10000n;
function outlookMsg({ subject, body = null, html = null, rtf = null, sender = "Giulio Bianchi", senderMail = "giulio.bianchi@example.invalid", to = "Lorenzo Verdi", headers = null, attachments = [], cpid = 1252, submit = "2026-10-29T09:46:53Z" }) {
  const tree = {
    "__substg1.0_001A001F": u16("IPM.Note"),
    "__substg1.0_0037001F": u16(subject),
    "__substg1.0_0C1A001F": u16(sender),
    "__substg1.0_5D01001F": u16(senderMail),
    "__substg1.0_0E04001F": u16(to),
    "__properties_version1.0": propsStream([[0x0039, 0x0040, filetime(submit)], [0x3fde, 0x0003, cpid]]),
  };
  if (headers) tree["__substg1.0_007D001F"] = u16(headers);
  if (body !== null) tree["__substg1.0_1000001F"] = u16(body);
  if (html !== null) tree["__substg1.0_10130102"] = Buffer.from(html, "latin1");
  if (rtf !== null) tree["__substg1.0_10090102"] = rtf;
  attachments.forEach((name, i) => {
    tree[`__attach_version1.0_#${String(i).padStart(8, "0")}`] = { "__substg1.0_3707001F": u16(name), "__substg1.0_37010102": Buffer.from("PK\u0003\u0004 finto") };
  });
  return makeCfb(tree);
}

test("e-mail .msg di Outlook: letta come thread (mittente, data, oggetto, messaggi citati, allegati), indirizzi redatti", () => {
  const body = [
    "Ciao Lorenzo,", "confermo che il campo Centro di costo è obbligatorio dalla wave 65.", "Abbiamo deciso di attivarlo il 25 luglio.", "",
    "Da: Lorenzo Verdi <lorenzo.verdi@example.invalid>", "Inviato: venerdì 15 luglio 2022 16:31", "A: Giulio Bianchi <giulio.bianchi@example.invalid>",
    "Oggetto: Campo Centro di costo", "", "Buongiorno, il campo Centro di costo va reso obbligatorio?", ""].join("\r\n");
  const msg = outlookMsg({ subject: "R: Campo Centro di costo", body, headers: "Received: from SRV1\r\nDate: Fri, 15 Jul 2022 15:42:10 +0000\r\nSubject: R: Campo Centro di costo\r\n", attachments: ["Campi.xlsx"] });
  const det = detectFormat("R_ Campo Centro di costo.msg", msg.subarray(0, 65536));
  assert.equal(det.parser, "msg", JSON.stringify(det));
  const src = tmp("c1g2-msg-");
  writeFileSync(join(src, "R_ Campo Centro di costo.msg"), msg);
  const ws = tmp("c1g2-msg-ws-");
  const r = ingestFolder(src, { root: ws, customer: "ENEL", scope: "XSC", today: "2026-12-10" });
  assert.equal(r.files.parsed, 1, JSON.stringify(r.files) + JSON.stringify(r.residue.files_by_reason));
  assert.equal(r.docs[0].kind, "thread-email");
  assert.equal(r.docs[0].format, "msg");
  const parsedDir = join(ws, "customers", "ENEL", "_inbox", "XSC", "parsed");
  const doc = JSON.parse(readFileSync(join(parsedDir, readdirSync(parsedDir).find((f) => f !== "_manifest.json")), "utf8"));
  assert.equal(doc.title, "R: Campo Centro di costo");
  assert.equal(doc.sections.length, 2, JSON.stringify(doc.sections.map((s) => s.meta)));
  assert.equal(doc.sections[0].meta.date, "Fri, 15 Jul 2022 15:42:10 +0000");
  assert.equal(doc.sections[1].meta.subject, "Campo Centro di costo");
  assert.match(doc.sections[0].paragraphs.join(" "), /campo Centro di costo è obbligatorio/);
  assert.deepEqual(doc.sections[0].records.filter((x) => x.kind === "attachment").map((x) => x.name), ["Campi.xlsx"]);
  assert.ok(doc.sections[0].records.some((x) => x.kind === "decision"), "la frase di decisione diventa un record");
  assert.doesNotMatch(JSON.stringify(doc), /example\.invalid/, "indirizzi redatti nel documento normalizzato");
  // senza intestazioni di trasporto: la data dal PR_CLIENT_SUBMIT_TIME; corpo solo HTML (cp 1252) con entità
  const msg2 = outlookMsg({ subject: "Mapping classi", body: "\r\n\r\n", html: "<html><body><p>In allegato le tabelle di mapping: la classe &egrave; obbligatoria.</p><p>Attivit\xe0 completata</p></body></html>", attachments: ["DE_CI.xlsx", "DE_SEDI.xlsx"] });
  const src2 = tmp("c1g2-msg2-");
  writeFileSync(join(src2, "Mapping classi.msg"), msg2);
  const h = harvest(src2, { root: tmp("c1g2-msg2-ws-"), customer: "ENEL", scope: "XSC" });
  assert.equal(h.manifest[0].status, "parsed", JSON.stringify(h.manifest[0]));
  const d2 = h.docs[0];
  assert.match(d2.sections[0].meta.date, /^2026-10-29T09:46:53/);
  assert.match(d2.sections[0].paragraphs.join(" "), /la classe è obbligatoria/);
  assert.match(d2.sections[0].paragraphs.join(" "), /Attività completata/);
  assert.deepEqual(d2.sections[0].records.map((x) => x.name), ["DE_CI.xlsx", "DE_SEDI.xlsx"]);
  // corpo solo in PR_RTF_COMPRESSED: l'esempio LZFu di [MS-OXRTFCP] e un RTF «MELA» non compresso con HTML incapsulato
  const lzfu = Buffer.from("2d0000002b0000004c5a4675f1c5c7a703000a00726370673132354232" + "0af32068656c090020627705b06c647d0a800fa0", "hex");
  const rtfText = "{\\rtf1\\ansi\\ansicpg1252\\fromhtml1 {\\fonttbl{\\f0 Arial;}}{\\*\\htmltag64 <p>}Il campo \\'e8 obbligatorio{\\*\\htmltag84 &nbsp;}\\htmlrtf \\par \\htmlrtf0 dalla wave 65 \\u8211? fine}";
  const mela = Buffer.concat([Buffer.alloc(16), Buffer.from(rtfText, "latin1")]);
  mela.writeUInt32LE(mela.length - 4, 0); mela.writeUInt32LE(rtfText.length, 4); mela.write("MELA", 8, "latin1");
  for (const [rtf, re] of [[lzfu, /hello world/], [mela, /Il campo è obbligatorio dalla wave 65 – fine/]]) {
    const src3 = tmp("c1g2-msg3-");
    writeFileSync(join(src3, "rtf.msg"), outlookMsg({ subject: "Solo RTF", body: "\r\n", rtf }));
    const h3 = harvest(src3, { root: tmp("c1g2-msg3-ws-"), customer: "ENEL", scope: "XSC" });
    assert.equal(h3.manifest[0].status, "parsed", JSON.stringify(h3.manifest[0]));
    assert.match(h3.docs[0].sections[0].paragraphs.join(" "), re);
    assert.doesNotMatch(JSON.stringify(h3.docs[0].sections), /htmltag|fonttbl|Arial|&nbsp;/);
  }
});

test("un Compound File che non è .xls né .msg resta deferred con un motivo corretto per la sua estensione", () => {
  const cfb = makeCfb({ WordDocument: Buffer.alloc(600, 1) });
  const det = detectFormat("vecchio.pub", cfb.subarray(0, 65536));
  assert.equal(det.residue?.class, "deferred");
  assert.match(det.residue.reason, /\.pub/);
  assert.doesNotMatch(det.residue.reason, /cartella Excel/);
});

// ——— 5. oggetto spezzato nei messaggi citati ———
// Sintomo: «Oggetto:» di un messaggio citato ripiegato su due righe (riga di continuazione indentata, come nelle
// intestazioni RFC) perdeva la seconda parte: la riga di continuazione era scartata.
test("e-mail: un'intestazione citata ripiegata (Oggetto su due righe) resta intera", () => {
  const eml = ["From: Giulio <giulio@example.invalid>", "Date: Thu, 29 Oct 2026 09:46:53 +0000", "Subject: R: ENEL - pianificazione attività di supporto", "", "Ok per me.", "",
    "Da: Lorenzo <lorenzo@example.invalid>", "Inviato: giovedì 29 ottobre 2026 08:00", "Oggetto: ENEL - pianificazione attività di supporto -",
    "  luglio 2022 (seconda parte)", "", "Ecco il piano.", ""].join("\r\n");
  const doc = parseEmail(Buffer.from(eml), { id: "e", source: "t.eml" });
  assert.equal(doc.sections[1].meta.subject, "ENEL - pianificazione attività di supporto - luglio 2022 (seconda parte)");
  assert.equal(doc.sections[1].paragraphs.join(" "), "Ecco il piano.");
});

// ——— 6. back-check: le affermazioni dei tipi senza attributi attesi (INV, GLS) ———
// Sintomo: un INV con un'affermazione inventata («si estende automaticamente dopo 90 giorni») passava il back-check
// (0 affermazioni, esito «passa»): T0 produce candidati INV e GLS e la loro affermazione centrale non era mai riletta.
const FAC = { F1: "doc-cliente-utente", F4: "vincolo", F5: "saas-core", F6: [], F7: "sap-ecc", F8: "specifica", F9: "continua", F10: "R1", F11: "deterministico", F12: "digerito", F13: { verified_at: "2026-12-10", release: "ignota" }, F15: "d'uso" };
const UNIT_TEXT = { "U.DOC0006.0009": "The qualification awarded will be referred to the company making the application and may not be intended as extended to the industrial group to which it belongs.",
  "U.DOC0006.0102": "Vendor Rating is a system that allows Enel, through the measurement of the performance of qualified enterprises, to oversee the technical and quality aspects of corporate procurement." };
const lookup = (u) => UNIT_TEXT[u] ?? null;
test("back-check: INV e GLS si rileggono (statement, term); le affermazioni libere prendono le unità da sources[].attributes", () => {
  const inv = (statement) => ({ id: "C.ENEL.XSC.INV.0001", type: "INV", title: "Qualifica", summary: "s", statement, facets: FAC, sources: [{ unit: "U.DOC0006.0009" }] });
  const fake = backcheck(inv("La qualifica si estende automaticamente a tutte le società del gruppo dopo 90 giorni"), lookup);
  assert.equal(fake.blocked, true, JSON.stringify(fake.results));
  assert.equal(fake.results.find((r) => r.attribute === "statement")?.verdict, "non-supportata");
  const ok = backcheck(inv("The qualification awarded is referred to the company making the application and is not extended to the industrial group"), lookup);
  assert.equal(ok.blocked, false, JSON.stringify(ok.results));
  assert.equal(ok.results.find((r) => r.attribute === "statement")?.verdict, "supportata");
  const gls = (term, extra = {}) => ({ id: "C.ENEL.XSC.GLS.0001", type: "GLS", title: term, summary: "s", term, facets: { ...FAC, F4: "regola-business" }, sources: [{ unit: "U.DOC0006.0102", attributes: ["term", "definition"] }], ...extra });
  assert.equal(backcheck(gls("Vendor Rating"), lookup).blocked, false);
  assert.equal(backcheck(gls("Supplier Scorecard Index"), lookup).blocked, true);
  // affermazione libera senza `units`: valgono le unità che in sources[] dichiarano quell'attributo
  const withClaim = backcheck(gls("Vendor Rating", { claims: [{ attribute: "definition", text: "a system that measures the performance of qualified enterprises" }] }), lookup);
  assert.equal(withClaim.results.find((r) => r.attribute === "definition")?.verdict, "supportata", JSON.stringify(withClaim.results));
});

// ——— 7. digest-plan per un soggetto nuovo: l'etichetta dalla bozza in _inbox/<S>/digested ———
// Sintomo: il comando dell'agente (`plan --subject <codice> --doc <DOC>`, senza --label) per il codice appena dato da
// next-code non trovava il soggetto: «label: null, candidates: 0» e domande su unità qualsiasi del documento.
test("digest-plan: senza --label, l'etichetta del soggetto si legge dalla bozza in _inbox/<S>/digested", () => {
  const src = tmp("c1g2-plan-");
  writeFileSync(join(src, "requisiti.md"), "# 1. Introduzione\n\nIl fornitore deve indicare il Paese di qualificazione nella domanda.\n\n# 2. Classi\n\nLa classe di interpello dipende dal fatturato annuo dichiarato.\n\n# 3. Rinnovo\n\nIl rinnovo si richiede sei mesi prima della scadenza della qualifica.\n");
  const ws = tmp("c1g2-plan-ws-");
  ingestFolder(src, { root: ws, customer: "ENEL", scope: "XSC", today: "2026-12-10" });
  const root = join(ws, "customers", "ENEL");
  const dig = join(root, "_inbox", "XSC", "digested");
  mkdirSync(dig, { recursive: true });
  writeFileSync(join(dig, "C.ENEL.XSC.FLD.0001.yaml"), YAML.stringify({ id: "C.ENEL.XSC.FLD.0001", type: "FLD", title: "Paese di qualificazione", label: { it: "Paese di qualificazione" } }));
  const db = openDb(join(root, "knowledge.db"));
  try {
    const p = planSubject(db, { subject: "C.ENEL.XSC.FLD.0001", type: "FLD", doc: "C.ENEL.XSC.DOC.0001", top: 3 });
    assert.equal(p.label, "Paese di qualificazione");
    assert.ok(p.candidates > 0, JSON.stringify(p).slice(0, 300));
    const mand = p.questions.find((q) => q.attribute === "mandatory");
    assert.match(mand.units[0].text, /Paese di qualificazione/);
  } finally { db.close(); }
});

// ——— 8. reindex dopo una copia del workspace: updated_at resta la data dell'ultima modifica del contenuto ———
// Sintomo: copiando la conoscenza (copia di lavoro, clone) le date dei file cambiano e il primo reindex allineava
// updated_at di ogni item alla data della copia: per collect (CHK «nuovi» della settimana) e status (debito delle
// quarantene) tutto sembrava appena modificato.
test("reindex dopo una copia: contenuto invariato ⇒ updated_at invariato (e la volta dopo nessuna rilettura); contenuto cambiato ⇒ aggiornato", () => {
  const ws = tmp("c1g2-copy-");
  const root = join(ws, "customers", "ACME");
  const dir = join(root, "kb", "scopes", "XSC", "checks");
  mkdirSync(dir, { recursive: true });
  const item = { id: "C.ACME.XSC.CHK.0001", type: "CHK", title: "Controllo baseline", summary: "Controllo ripetitivo della baseline.", kind: "health", how: { verb: "OBS", expect: "baseline invariata" }, cost: "cheap", deterministic: true, frequency: "settimanale", cluster: ["CL-CHK-001"], facets: { ...FAC, F4: "check", F12: "clusterizzato" }, sources: [{ doc: "C.ACME.XSC.DOC.0001" }] };
  const file = join(dir, "C.ACME.XSC.CHK.0001.yaml");
  writeFileSync(file, YAML.stringify(item));
  const old = new Date("2026-01-15T10:00:00Z");
  utimesSync(file, old, old);
  const r1 = reindex(root, join(root, "knowledge.db"), { clustersDir: null });
  assert.equal(r1.upserted, 1, JSON.stringify(r1));
  const at = (r, code) => { const db = openDb(join(r, "knowledge.db")); try { return db.prepare("select updated_at from items where code=?").get(code).updated_at; } finally { db.close(); } };
  assert.equal(at(root, item.id), old.toISOString());
  // copia: stessa conoscenza, file con la data di oggi
  const root2 = join(tmp("c1g2-copy2-"), "ACME");
  cpSync(root, root2, { recursive: true });
  const now = new Date();
  utimesSync(join(root2, "kb", "scopes", "XSC", "checks", "C.ACME.XSC.CHK.0001.yaml"), now, now);
  const r2 = reindex(root2, join(root2, "knowledge.db"), { clustersDir: null });
  assert.deepEqual([r2.upserted, r2.unchanged], [0, 1], JSON.stringify(r2));
  assert.equal(at(root2, item.id), old.toISOString(), "la copia non cambia la data dell'ultima modifica");
  const r3 = reindex(root2, join(root2, "knowledge.db"), { clustersDir: null });
  assert.equal(r3.reread ?? 0, 0, `terzo reindex incrementale: ${JSON.stringify(r3)}`);
  // contenuto cambiato ⇒ updated_at = data del file
  const f2 = join(root2, "kb", "scopes", "XSC", "checks", "C.ACME.XSC.CHK.0001.yaml");
  writeFileSync(f2, YAML.stringify({ ...item, summary: "Controllo ripetitivo della baseline, ogni lunedì." }));
  const later = new Date(now.getTime() + 60000);
  utimesSync(f2, later, later);
  const r4 = reindex(root2, join(root2, "knowledge.db"), { clustersDir: null });
  assert.equal(r4.upserted, 1);
  assert.equal(at(root2, item.id), later.toISOString());
});

// ——— 9. header del dispatch: il codice di sessione SES ———
// Sintomo (lezioni ENEL L.ENEL.XSC.LSN.0002 e .0003): «session: dd99617c-… (codice SES non presente nell'header)».
// Gli agenti di contesto devono scrivere il SES nella lezione e passarlo a dt-eval (--session <SES>), ma l'header di
// templates/agent-prompt.md non lo portava.
test("agent-prompt: l'header porta il codice di sessione (session: SES.…), validato dallo schema; gli agenti dicono da dove leggerlo", () => {
  const TEMPLATE = read("templates/agent-prompt.md");
  assert.match(TEMPLATE.split("```")[1], /^session: \{session\}$/m);
  const prompt = renderPrompt(TEMPLATE, { task_id: "TSK.ENEL.XSC.EXT.0001", session: "SES.ENEL.20261210.001", customer: "ENEL", scope: "XSC", mode: "nrt", tier: "T0", depth: "standard",
    budget_tokens: 40000, budget_minutes: 15, allowed_paths: ["customers/ENEL/_inbox/XSC/**"], task: "Completare i grezzi", inputs: null, expected_output: null, constraints: [], resume: null });
  const h = parsePromptHeader(prompt);
  assert.equal(h.session, "SES.ENEL.20261210.001");
  assert.equal(validatePrompt(h).ok, true, validatePrompt(h).errors.join("; "));
  assert.equal(validatePrompt({ ...h, session: "dd99617c-d1d7 (codice SES non presente)" }).ok, false);
  for (const a of ["scope-extractor", "scope-digester", "cluster-validator"]) assert.match(read(`agents/${a}.md`), /`session` dell'header/, a);
  assert.match(read("skills/agent-manager/SKILL.md"), /`session`/);
});

// ——— 10. tipo di documento: i requisiti e le specifiche funzionali sono documenti di progetto, non manuali d'uso ———
test("profilo DOC: requisiti, specifiche e design (Requirements_*, Standard requirements, specifica funzionale) ⇒ doc-progetto", () => {
  for (const name of ["Standard requirements_eng_FETR15.docx", "Requirements_SPPT22_eng_v3 (1).docx", "Specifica funzionale ordini.docx", "Requisiti tecnici fornitori.pdf", "Functional Design PR.docx", "Analisi funzionale catalogo.docx"]) {
    assert.equal(detectKind({ format: name.endsWith(".pdf") ? "pdf" : "docx", title: "x" }, { source: name }), "doc-progetto", name);
  }
  assert.equal(detectKind({ format: "pdf", title: "x" }, { source: "WeBUY-PPR-Rifiuto_Richiesta_di_Acquisto.pdf" }), "manuale-utente");
});
