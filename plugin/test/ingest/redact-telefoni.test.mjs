// Punto aperto 3 (pa-2, ENEL): «366835-2023» (numero di pratica/protocollo nnnnnn-aaaa) era redatto come telefono: il
// cellulare italiano ammetteva i separatori in qualunque punto (3 cifre + 3 + 4, «366» «835» «-2023»). Ora un cellulare
// si raggruppa dopo il prefisso di 3 cifre (o 10 cifre di fila) e la forma della pratica (6 cifre, «-» o «/», anno) non
// è mai un telefono; in più i numeri internazionali con «+» (non solo +39), che prima passavano in chiaro.
// Revisione di sicurezza: un telefono vero seguito da «-aaaa»/«/aaaa» resta mascherato (l'esclusione vale solo per la
// forma della pratica) e un telefono dentro una sequenza lunga di cifre non passa in chiaro. Numeri SINTETICI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { redactText } from "../../scripts/chrome/redact.mjs";
import { makeUnitRedactor } from "../../scripts/ingest/redact.mjs";

const red = (t, profile = "standard") => redactText(t, { profile, env: {} });

const PHONES = [
  // cellulari italiani
  "347 123 4567", "3471234567", "347-1234567", "347/1234567", "347.123.4567", "347 1234567", "366 835 2023",
  "+39 347 123 4567", "+393471234567", "0039 347 1234567",
  // fissi italiani
  "06 12345678", "02-12345678", "0444 123456", "+39 06 1234 5678", "+39 02 1234 5678",
  // internazionali
  "+44 20 7946 0958", "+1 (212) 555-0100", "+34 912 345 678", "+40 21 123 4567", "+55 11 91234-5678", "+49 30 12345678",
];
const NOT_PHONES = [
  "366835-2023", "pratica 366835/2023", "protocollo n. 123456-2024", "rif. 066835-2023", "366835 2023",
  "Scansione 2026-09-09 161136.pdf", "dimensione 345678901 byte", "aumento del +12.345.678", "+1 234 ordini", "+30-40%",
];

test("telefoni veri (italiani e internazionali): mascherati in entrambi i profili", () => {
  for (const t of PHONES) for (const profile of ["standard", "strict"]) {
    const r = red(`chiamare il ${t} per assistenza`, profile);
    assert.equal(r.text, "chiamare il [tel] per assistenza", `${profile}: ${t} → ${r.text}`);
    assert.ok(r.masks.includes("telefono"));
  }
});

test("numeri di pratica/protocollo nnnnnn-aaaa e altri numeri: non sono telefoni", () => {
  for (const t of NOT_PHONES) for (const profile of ["standard", "strict"]) {
    const r = red(`la ${t} è registrata`, profile);
    assert.ok(!r.masks.includes("telefono"), `${profile}: ${t} redatto come telefono → ${r.text}`);
    assert.ok(r.text.includes(t), `${profile}: ${t} alterato → ${r.text}`);
  }
});

test("revisione di sicurezza: telefono seguito da /aaaa o -aaaa e telefono dentro una sequenza lunga restano mascherati", () => {
  const CASES = [
    // telefono vero seguito da un anno: si maschera il telefono, l'anno resta
    ["3331234567/2023", "[tel]/2023"], ["347 123 4567-2024", "[tel]-2024"], ["347/1234567-2023", "[tel]-2023"],
    ["06 1234567/2023", "[tel]/2023"], ["0612345-2023", "[tel]-2023"], ["02-12345678/2019", "[tel]/2019"],
    ["+39 347 1234567/2023", "[tel]/2023"], ["0039 347 1234567/2023", "[tel]/2023"],
    // nei rami +39 e 0039 il trattino è un separatore del numero: l'anno finisce nella maschera (più redatto, mai meno)
    ["0039 347 1234567-2023", "[tel]"],
    // internazionale in una sequenza di più di 15 cifre: al più 15 cifre per il telefono, il resto si rilegge
    ["+44 20 7946 0958 1234 5678", "[tel] 1234 5678"], ["+1 415 555 2671 0000 1111 2222", "[tel] 1111 2222"],
    ["+4420794609581234567890", "[tel]"], ["+49 30 1234 5678 9012 +44 20 7946 0958", "[tel] 9012 [tel]"],
  ];
  for (const [t, want] of CASES) for (const profile of ["standard", "strict"]) {
    const r = red(`numero ${t} fine`, profile);
    assert.equal(r.text, `numero ${want} fine`, `${profile}: ${t} → ${r.text}`);
    assert.ok(r.masks.includes("telefono"));
  }
});

test("ingestione: l'unità con il numero di pratica resta leggibile, il telefono nella stessa frase no", () => {
  const redact = makeUnitRedactor({ profile: "strict", env: {} });
  const { unit, masks } = redact({ id: "U.DOC0001.0001", type: "testo", text: "Pratica 366835-2023 aperta dal fornitore; referente al 347 123 4567." });
  assert.equal(unit.text, "Pratica 366835-2023 aperta dal fornitore; referente al [tel].");
  assert.deepEqual(masks, ["telefono"]);
});
