// Font simbolici nei PDF (pa-2, punto 2): Symbol e Wingdings non hanno lettere ma simboli, e il testo estratto li
// presenta in due modi, entrambi illeggibili senza una tabella:
//   - font semplice senza /ToUnicode: il codice di un byte (0xAE) letto come Latin-1 dava «®» al posto di «→»;
//   - /ToUnicode verso l'area d'uso privato (U+F020–U+F0FF = U+F000 + codice del font: è così che Word e i suoi PDF
//     scrivono i caratteri «inserisci simbolo»): U+F0E0 diventava un punto elenco per qualunque font.
// La tabella si sceglie dal nome del font (/BaseFont, senza il prefisso di sottoinsieme "ABCDEF+"): lo stesso codice
// vuol dire cose diverse (0xE0: losanga «◊» in Symbol, freccia «→» in Wingdings). Font non riconosciuto ⇒ nessuna
// tabella indovinata: il carattere PUA resta un punto elenco come prima.
//
// Fonti delle tabelle:
//   SYMBOL     codifica Adobe Symbol (Adobe Glyph List / mappatura Unicode SYMBOL.TXT), parte alta 0xA1–0xFE: frecce,
//              operatori e simboli. La parte bassa (0x20–0x7E, lettere greche) non è mappata: resta il comportamento di prima.
//              I pezzi di parentesi e integrali grandi (0xBD, 0xBE, 0xE6–0xEF, 0xF3–0xFE) non sono caratteri: "".
//   WINGDINGS  font Microsoft Wingdings, solo i glifi di uso testuale certi: le frecce che Word inserisce correggendo
//              «-->», «<--», «==>», «<==», «<=>» (0xDF–0xEE, 0xF3) e le frecce bianche (0xEF–0xF2), i punti elenco della
//              raccolta di Word, spunte e caselle, le faccine di «:)» e «:(».
//              Le frecce larghe e pesanti di Wingdings (Unicode 13: U+1F868…, poco presenti nei font) diventano la freccia
//              di base dello stesso verso — singola per 0xDF–0xE6, doppia per 0xE7–0xEE e per «<=>»: si cercano e si
//              leggono come «→» e «⇒», che è ciò che l'autore ha digitato.
//   Punti elenco (•, ▪, ●, ■, ◆, ❖, ❑, ➢ di Symbol e Wingdings) → «• »: il segmentatore riconosce le liste da «•».
// Wingdings 2 e 3, Webdings, ZapfDingbats: tabelle diverse, non mappate (punto elenco come prima).
//
//   symbolFamily(baseFont) → "symbol" | "wingdings" | null
//   symbolChar(family, code) → stringa | null (codice fuori tabella)
//   mapPrivateUse(text, family) → il testo con i caratteri U+F020–U+F0FF della famiglia mappati; gli altri caratteri
//       dell'area d'uso privato (e quelli fuori tabella) → «• »

export const BULLET = "• ";
const PUA = /[-]/g;

export const SYMBOL = Object.freeze({
  0xa1: "ϒ", 0xa2: "′", 0xa3: "≤", 0xa4: "⁄", 0xa5: "∞", 0xa6: "ƒ", 0xa7: "♣", 0xa8: "♦", 0xa9: "♥", 0xaa: "♠",
  0xab: "↔", 0xac: "←", 0xad: "↑", 0xae: "→", 0xaf: "↓",
  0xb0: "°", 0xb1: "±", 0xb2: "″", 0xb3: "≥", 0xb4: "×", 0xb5: "∝", 0xb6: "∂", 0xb7: BULLET, 0xb8: "÷", 0xb9: "≠", 0xba: "≡",
  0xbb: "≈", 0xbc: "…", 0xbd: "", 0xbe: "", 0xbf: "↵",
  0xc0: "ℵ", 0xc1: "ℑ", 0xc2: "ℜ", 0xc3: "℘", 0xc4: "⊗", 0xc5: "⊕", 0xc6: "∅", 0xc7: "∩", 0xc8: "∪", 0xc9: "⊃", 0xca: "⊇",
  0xcb: "⊄", 0xcc: "⊂", 0xcd: "⊆", 0xce: "∈", 0xcf: "∉",
  0xd0: "∠", 0xd1: "∇", 0xd2: "®", 0xd3: "©", 0xd4: "™", 0xd5: "∏", 0xd6: "√", 0xd7: "⋅", 0xd8: "¬", 0xd9: "∧", 0xda: "∨",
  0xdb: "⇔", 0xdc: "⇐", 0xdd: "⇑", 0xde: "⇒", 0xdf: "⇓",
  0xe0: "◊", 0xe1: "〈", 0xe2: "®", 0xe3: "©", 0xe4: "™", 0xe5: "∑",
  0xe6: "", 0xe7: "", 0xe8: "", 0xe9: "", 0xea: "", 0xeb: "", 0xec: "", 0xed: "", 0xee: "", 0xef: "",
  0xf1: "〉", 0xf2: "∫",
  0xf3: "", 0xf4: "", 0xf5: "", 0xf6: "", 0xf7: "", 0xf8: "", 0xf9: "", 0xfa: "", 0xfb: "", 0xfc: "", 0xfd: "", 0xfe: "",
});

export const WINGDINGS = Object.freeze({
  0x20: " ",
  0x4a: "☺", 0x4c: "☹",                                                       // «:)» e «:(» corretti da Word
  0x6c: BULLET, 0x6e: BULLET, 0x6f: "□", 0x71: BULLET, 0x75: BULLET, 0x76: BULLET, // ● ■ □ ❑ ◆ ❖ (punti elenco di Word)
  0xa7: BULLET, 0xd8: BULLET,                                                  // ▪ e ➢ (punti elenco di Word)
  0xdf: "←", 0xe0: "→", 0xe1: "↑", 0xe2: "↓", 0xe3: "↖", 0xe4: "↗", 0xe5: "↙", 0xe6: "↘", // «<--», «-->»
  0xe7: "⇐", 0xe8: "⇒", 0xe9: "⇑", 0xea: "⇓", 0xeb: "⇖", 0xec: "⇗", 0xed: "⇙", 0xee: "⇘", // «<==», «==>»
  0xef: "⇦", 0xf0: "⇨", 0xf1: "⇧", 0xf2: "⇩", 0xf3: "⇔",                      // frecce bianche; «<=>»
  0xfb: "✗", 0xfc: "✓", 0xfd: "☒", 0xfe: "☑",
});

const TABLES = { symbol: SYMBOL, wingdings: WINGDINGS };

export function symbolFamily(baseFont) {
  const n = String(baseFont ?? "").replace(/^[A-Z]{6}\+/, "");
  if (/^symbol(?:mt|ps)?(?:[-,](?:regular|normal))?$/i.test(n)) return "symbol";
  if (/^wingdings(?:[-,](?:regular|normal))?$/i.test(n)) return "wingdings";
  return null;
}

export function symbolChar(family, code) {
  const t = TABLES[family];
  return t && Object.hasOwn(t, code) ? t[code] : null;
}

export function mapPrivateUse(text, family) {
  return String(text).replace(PUA, (c) => {
    const cp = c.charCodeAt(0);
    const m = cp >= 0xf020 && cp <= 0xf0ff ? symbolChar(family, cp - 0xf000) : null;
    return m ?? BULLET;
  });
}
