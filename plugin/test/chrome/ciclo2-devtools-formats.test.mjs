// 10/12/2026 (ciclo 2 di bug fixing): formati di take_snapshot di Chrome DevTools MCP dopo la 1.9 (verificati sul codice di
// SnapshotFormatter/McpResponse delle versioni 1.11.0 e 1.16.0 e sulle catture reali delle sessioni di AVVA, plugin
// ufficiale chrome-devtools-mcp 1.11.0):
//  - 1.11: lo StaticText non stampa il ruolo (`uid=2_1 "Login"`): il parser prendeva `"Login"` come ruolo e perdeva il testo;
//  - 1.16: un nodo senza id non stampa `uid=` (radice `generic` di uno snapshot con selettore, nodi senza backendNodeId);
//  - 1.11+: `uid=` vuoto, suffisso «[selected in the DevTools Elements panel]»;
//  - albero JSON (structuredContent / client a riga di comando) e codifiche sperimentali (--experimentalDataFormat=toon|gcf):
//    si legge ciò che si può e il problema si traccia (warnings), mai un errore.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSnapshot, detectFormat } from "../../scripts/chrome/snapshot-parse.mjs";

const V111 = [
  "## Latest page snapshot",
  'uid=2_0 RootWebArea "Login" url="https://acme-sbx.jaggaer.com/login"',
  '  uid=2_1 "Login"',
  '  uid=2_2 button "Italiano "',
  '  uid=2_3 "Global S2P"',
  "  uid=2_4 form",
  '    uid=2_5 "Nome Utente"',
  '    uid=2_6 textbox "Nome Utente" focusable focused',
  '    uid=2_7 "Password dimenticata? Contatta l\'amministratore"',
  '    uid=2_8 link url="https://acme-sbx.jaggaer.com/reset"',
  '    uid=2_9 button "Elimina riga" [selected in the DevTools Elements panel]',
  "  uid=2_10 ignored",
  "  uid=2_11 alert",
  '    uid=2_12 "Errore: campo obbligatorio"',
  '  uid=2_13 heading "Oppure accedi con SSO" level="4"',
  "",
].join("\n");

test("1.11: StaticText senza ruolo ⇒ testo (non un elemento con ruolo fra virgolette)", () => {
  const p = parseSnapshot(V111, { family: "chrome-devtools" });
  assert.equal(p.format, "chrome-devtools");
  assert.equal(p.formatMismatch, undefined);
  assert.equal(p.title, "Login");
  assert.equal(p.url, "https://acme-sbx.jaggaer.com/login");
  assert.ok(!p.elements.some((e) => /^"/.test(e.role)), JSON.stringify(p.elements.map((e) => e.role)));
  for (const t of ["Login", "Global S2P", "Nome Utente", "Password dimenticata? Contatta l'amministratore", "Errore: campo obbligatorio"]) assert.ok(p.texts.includes(t), t);
  const by = Object.fromEntries(p.elements.map((e) => [e.ref, e]));
  assert.deepEqual([by["2_2"].role, by["2_2"].name], ["button", "Italiano"]);
  assert.deepEqual([by["2_6"].role, by["2_6"].name], ["textbox", "Nome Utente"]);
  assert.deepEqual([by["2_8"].role, by["2_8"].name, by["2_8"].url], ["link", "", "https://acme-sbx.jaggaer.com/reset"]);
  assert.deepEqual([by["2_9"].role, by["2_9"].name], ["button", "Elimina riga"]);
  assert.equal(by["2_9"].selected, undefined);
  assert.deepEqual(p.messages, [{ text: "Errore: campo obbligatorio", role: "alert" }]);
  assert.deepEqual(p.headings, [{ text: "Oppure accedi con SSO", level: 4 }]);
  assert.ok(p.allRefs.includes("2_1") && p.allRefs.includes("2_12"));
  assert.equal(p.warnings, undefined);
});

test("1.16: nodi senza id (nessun uid=) dentro l'albero ⇒ letti senza ref; le righe di testo fuori dall'albero no", () => {
  const text = [
    "Note: there is a selected element in the DevTools Elements panel but it is not included into the current a11y tree snapshot.",
    "Get a verbose snapshot to include all elements if you are interested in the selected element.",
    "",
    "## Latest page snapshot",
    "generic",
    '  uid=5_1 heading "Ordini" level="1"',
    '  uid=5_2 button "Nuovo ordine"',
    '  "Testo senza id"',
    '  link "Aiuto" url="https://acme-sbx.jaggaer.com/help"',
    "  uid= \"Testo con uid vuoto\"",
    '  uid=5_3 "Fine"',
    "",
  ].join("\n");
  assert.equal(detectFormat(text), "chrome-devtools");
  const p = parseSnapshot(text, { family: "chrome-devtools" });
  assert.ok(p.texts.includes("Testo senza id"));
  assert.ok(p.texts.includes("Testo con uid vuoto"));
  assert.ok(p.texts.includes("Fine"));
  const help = p.elements.find((e) => e.name === "Aiuto");
  assert.ok(help && help.role === "link" && help.ref === null, JSON.stringify(help));
  assert.ok(p.elements.some((e) => e.ref === "5_2" && e.name === "Nuovo ordine"));
  assert.ok(!p.elements.some((e) => /^(Note|Get)$/.test(e.role)), JSON.stringify(p.elements));
  assert.ok(!p.allRefs.includes(""), "un uid vuoto non è un ref");
  assert.ok(!p.allRefs.some((r) => /"/.test(r)), JSON.stringify(p.allRefs));
  // senza intestazione (file salvato da take_snapshot con filePath e selettore): la radice senza id apre l'albero
  const saved = 'generic\n  uid=6_1 button "Salva"\n  "Testo libero"\n';
  const q = parseSnapshot(saved, { family: "chrome-devtools" });
  assert.ok(q.texts.includes("Testo libero"));
  assert.ok(q.elements.some((e) => e.ref === "6_1" && e.name === "Salva"));
});

test("albero JSON (structuredContent) ⇒ letto come DevTools; codifiche sperimentali ⇒ al meglio e tracciate", () => {
  const tree = { id: "7_0", role: "RootWebArea", name: "Contratti", url: "https://acme-sbx.jaggaer.com/con", children: [
    { id: "7_1", role: "heading", name: "Contratti", level: 1 },
    { id: "7_2", role: "button", name: "Elimina contratto", disableable: true },
    { id: "7_3", role: "StaticText", name: "Nessun risultato" },
  ] };
  for (const text of [JSON.stringify({ snapshot: tree }), JSON.stringify(tree, null, 2)]) {
    assert.equal(detectFormat(text), "chrome-devtools");
    const p = parseSnapshot(text, { family: "chrome-devtools" });
    assert.equal(p.title, "Contratti");
    assert.equal(p.url, "https://acme-sbx.jaggaer.com/con");
    assert.ok(p.elements.some((e) => e.ref === "7_2" && e.role === "button" && e.name === "Elimina contratto"));
    assert.ok(p.texts.includes("Nessun risultato"));
    assert.deepEqual(p.headings, [{ text: "Contratti", level: 1 }]);
  }
  // TOON (forma a elenco): nomi e testi letti, nessun ref legato (formatMismatch), avviso nel risultato
  const toon = [
    "## Latest page snapshot",
    "id: 8_0",
    "role: RootWebArea",
    "name: Fornitori",
    'url: "https://acme-sbx.jaggaer.com/ven"',
    "children[2]:",
    "  - id: 8_1",
    "    role: button",
    "    name: Rimuovi fornitore",
    "  - id: 8_2",
    "    role: StaticText",
    "    name: Elenco vuoto",
    "",
  ].join("\n");
  const t = parseSnapshot(toon, { family: "chrome-devtools" });
  assert.equal(t.format, "chrome-devtools");
  assert.ok(t.formatMismatch, "nessun ref legato da una codifica letta al meglio");
  assert.ok(t.elements.some((e) => e.ref === "8_1" && e.name === "Rimuovi fornitore"), JSON.stringify(t.elements));
  assert.ok(t.texts.includes("Elenco vuoto"));
  assert.ok(t.warnings?.length >= 1);
  // codifica ignota dopo l'intestazione: nessuna eccezione, testo semplice e avviso
  const gcf = "## Latest page snapshot\n@gcf 1\n#0|RootWebArea|Pagina\n";
  const g = parseSnapshot(gcf, { family: "chrome-devtools" });
  assert.ok(g.warnings?.length >= 1);
});
