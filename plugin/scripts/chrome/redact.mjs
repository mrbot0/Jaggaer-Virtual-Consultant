// Redazione alla cattura (§54.2, K6.2/K6.3): observe-append e chrome/capture la applicano PRIMA di
// scrivere. Solo moduli built-in: è sul percorso caldo di observe-append.
//  - profilo standard: e-mail, partita IVA, codice fiscale, IBAN, telefoni, valori delle variabili
//    d'ambiente note (NRT_*, XRAY_*, JIRA_* e nomi da segreto), credenziali negli URL e token;
//  - profilo strict (pre-produzione, produzione, Jira): in più gli importi con valuta;
//  - testo libero oltre 40 caratteri troncato nell'OBS (ciò che non si maschera con certezza).
export const PROFILES = ["standard", "strict"];
export const FREE_TEXT_MAX = 40;

// §51.3: sandbox/dev standard; preprod e prod strict; Jira sempre strict. Ambiente ignoto ⇒ strict.
export function profileFor({ envType = null, jira = false, declared = null } = {}) {
  if (jira) return "strict";
  if (declared === "strict") return "strict";
  if (envType === "sandbox" || envType === "dev") return declared === "strict" ? "strict" : "standard";
  return "strict";
}

const ENV_NAME = /^(NRT|XRAY|JIRA)_|TOKEN|SECRET|PASSW(OR)?D|API_?KEY|PRIVATE|CREDENTIAL/i;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// 10/12/2026 (ciclo 1, xlsx ENEL con 376k righe: 6,6 s su 142 s solo qui): l'elenco ordinato dei segreti di un oggetto
// `env` del chiamante (secretEnv, creato una volta per redattore) si calcola una volta; process.env si rilegge sempre.
const SECRETS = new WeakMap();
function envSecrets(env) {
  const cache = env && typeof env === "object" && env !== process.env;
  if (cache && SECRETS.has(env)) return SECRETS.get(env);
  const out = [];
  for (const [k, v] of Object.entries(env ?? {})) if (ENV_NAME.test(k) && typeof v === "string" && v.length >= 4) out.push(v);
  out.sort((a, b) => b.length - a.length);
  if (cache) SECRETS.set(env, out);
  return out;
}
// N1 (27/10/2026): le sole variabili da segreto dell'ambiente, in un oggetto semplice: chi redige migliaia di testi in una
// chiamata (observe-append sulle pagine pesanti) lo calcola una volta e lo passa come `env` (stesso risultato: redactText
// considera solo queste variabili; leggere process.env a ogni testo costa).
export function secretEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env ?? {})) if (ENV_NAME.test(k) && typeof v === "string" && v.length >= 4) out[k] = v;
  return out;
}

// 10/12/2026 (ciclo 1, requisiti di qualifica ENEL): «Basic requirements for the qualification» diventava «Basic [segreto]
// for the qualification». Dopo Basic e Token (parole comuni nella prosa) è una credenziale solo un valore che ne ha la
// forma: una cifra, uno di + / = ~, un punto interno (JWT) o un cambio minuscola→maiuscola (base64); una parola
// (minuscola, Maiuscola, MAIUSCOLA, un identificativo con «_» come DE_DATA_TYPE, anche con trattini e punteggiatura finale)
// è testo, e il valore sta sulla stessa riga («RuleType Basic» a fine cella e la riga dopo non sono una credenziale).
// Dopo Bearer (schema di autenticazione, raro nella prosa) si maschera sempre, come prima.
const looksLikeCredential = (v) => { const core = v.replace(/[.\-]+$/, ""); return /[0-9+/=~]/.test(core) || /[^.]\.[^.]/.test(core) || /[a-z][A-Z]/.test(core) || core.length > 40; };
// [nome, regex, sostituto]; l'ordine conta (IBAN prima della P.IVA, telefoni dopo i codici).
const BASE = [
  ["url-credentials", /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1***@"],
  ["token", /\b(?:(Bearer)\s+|(Basic|Token)[ \t]+)([A-Za-z0-9._~+/=-]{6,})/g, (m, b, k, v) => (b ? `${b} [segreto]` : looksLikeCredential(v) ? `${k} [segreto]` : m)],
  ["email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[email]"],
  ["iban", /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,3})?\b/g, "[iban]"],
  ["codice-fiscale", /\b[A-Z]{6}[0-9LMNPQRSTUV]{2}[A-EHLMPR-T][0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{3}[A-Z]\b/gi, "[cf]"],
  ["partita-iva", /\b(?:IT[ ]?)?\d{11}\b/g, "[piva]"],
  // 19/11/2026 (ciclo 1, nomi di file reali): un orario dopo una data («2026-09-09 161136») e le dimensioni in byte
  // («345678901 byte») non sono telefoni — niente numero subito dopo una cifra e un separatore di data, né prima di byte/B
  // 11/12/2026 (pa-2, punto 3, ENEL): «366835-2023», numero di pratica/protocollo nnnnnn-aaaa, era un cellulare (separatori
  // in qualunque punto: «366» «835» «-2023»). Ora: (a) internazionale con «+» — +39 come prima, altri prefissi (prima in
  // chiaro) con 8–15 cifre in tutto, separatori spazio, trattino, parentesi (mai il punto: «+12.345.678» è un importo);
  // 0039 come prima, gli altri «00…» no (i numeri SAP con zeri iniziali); (b) cellulare italiano 3xx: 10 cifre di fila, o
  // separatore dopo le prime 3 cifre (3+6/7, 3+3+3/4) — mai 6+4; (c) fisso 0x… come prima. Nessun numero seguito da
  // «-aaaa» o «/aaaa» (anno 19xx/20xx) è un telefono.
  ["telefono", /(?<![\w+])\+(?:39[ .-]?\d{2,4}(?:[ .-]?\d{2,4}){2,3}\b|(?!39)[1-9]\d{0,2}(?:[ -]?(?:\(\d{1,4}\)|\d{1,4})){2,5}(?![\d.,]\d))|\b0039[ .-]?\d{2,4}(?:[ .-]?\d{2,4}){2,3}\b|(?<!\d[-./:])\b3\d{2}(?:\d{6,7}|[ .\/-]\d{6,7}|[ .-]\d{3}[ .-]\d{3,4})\b(?![-/](?:19|20)\d{2}\b)(?!\s?(?:bytes?|B)\b)|(?<!\d[-./:])\b0\d{1,3}[ .-]?\d{5,8}\b(?![-/](?:19|20)\d{2}\b)(?!\s?(?:bytes?|B)\b)/g,
    (m) => { if (/^\+(?!39)/.test(m)) { const n = m.replace(/\D/g, "").length; if (n < 8 || n > 15) return m; } return "[tel]"; }],
];
const NEED = { "url-credentials": (s) => s.includes("://"), token: (s) => s.includes("Bearer") || s.includes("Basic") || s.includes("Token"), email: (s) => s.includes("@"),
  iban: (s, d) => d, "codice-fiscale": (s) => s.length >= 16, "partita-iva": (s, d) => d, telefono: (s, d) => d, importo: (s, d) => d };
const AMOUNT = ["importo", /(?:€|EUR|USD|CHF|£|\$)[ ]?\d{1,3}(?:[.,' ]\d{3})*(?:[.,]\d{1,2})?|\b\d{1,3}(?:[.,' ]\d{3})*(?:[.,]\d{1,2})?[ ]?(?:€|EUR|euro|USD|CHF|£)(?![A-Za-z])/gi, "[importo]"];

// → { text, masks: [tipo…] }
export function redactText(text, { profile = "strict", env = process.env } = {}) {
  if (typeof text !== "string" || !text) return { text, masks: [] };
  let s = text;
  const masks = new Set();
  // 19/11/2026 (ciclo 1: ~1 s per documento pesante): nessuna RegExp per segreto e per stringa, sostituzione letterale
  for (const v of envSecrets(env)) {
    if (s.includes(v)) { masks.add("env"); s = s.split(v).join("[segreto]"); }
  }
  // 10/12/2026 (ciclo 1, prestazioni): ogni regola ha una condizione necessaria economica (una cifra, «@», «://», la parola
  // chiave, 16 caratteri): senza, la RegExp non può trovare nulla e non si esegue (stesso risultato, molte meno RegExp
  // sulle celle di testo dei fogli grandi)
  const digit = /\d/.test(s);
  for (const [name, re, rep] of profile === "strict" ? [...BASE, AMOUNT] : BASE) {
    if (!NEED[name](s, digit)) continue;
    re.lastIndex = 0;
    if (!re.test(s)) continue;
    re.lastIndex = 0;
    const out = s.replace(re, rep);
    if (out !== s) { masks.add(name); s = out; }   // un sostituto-funzione può lasciare il testo com'è (token: una parola)
  }
  return { text: s, masks: [...masks] };
}

export const redact = (text, opts) => redactText(text, opts).text;

// Testo libero nell'OBS: redatto e, oltre 40 caratteri, troncato.
export function freeText(text, opts = {}) {
  const r = redactText(text, opts);
  if (typeof r.text !== "string") return r;
  if (r.text.length > FREE_TEXT_MAX) return { text: `${r.text.slice(0, FREE_TEXT_MAX - 1)}…`, masks: [...r.masks, "troncato"] };
  return r;
}
