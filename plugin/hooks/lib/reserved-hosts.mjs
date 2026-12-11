// Host riservati e nomi di rete locale per la capacità host_non_dichiarati (11/12/2026, punto 8 e correzioni della revisione
// di sicurezza). In sandbox e pre-produzione verificate, profili standard e piano, un host fuori da allowed_hosts non si nega
// (decisione dell'utente), tranne:
//  - gli host riservati: quelli delle ALTRE voci di environments.yaml del cliente (istantanea presa da /use env in
//    session.env.reserved, unita al file vivo: togliere una voce non libera niente) e quelli degli environments.yaml degli
//    altri clienti del workspace;
//  - gli host con lo stesso dominio registrabile di un host dell'ambiente corrente (con ogni probabilità un altro tenant);
//  - i nomi di rete locale (localhost, *.localhost, nomi senza punto, .local, .internal, .lan, .corp, home.arpa).
// Funzioni pure (niente I/O, niente YAML): le usano scripts/admin/session.mjs (istantanea) e guards/browser.mjs (verifica).
import { createHash } from "node:crypto";
import { normalizeHost } from "./browser-tools.mjs";

// Host senza porta, minuscolo, IDN in punycode ("" se non valido).
export const bareHost = (h) => normalizeHost(h).replace(/:\d+$/, "");

// Host di una voce di environments.yaml: allowed_hosts e host di base_url.
export function entryHosts(e) {
  const out = [];
  for (const h of Array.isArray(e?.allowed_hosts) ? e.allowed_hosts : []) if (typeof h === "string") out.push(bareHost(h));
  if (typeof e?.base_url === "string") { try { out.push(bareHost(new URL(e.base_url).hostname)); } catch { /* base_url non valido: lo nega validate-env */ } }
  return [...new Set(out.filter(Boolean))];
}

// Impronta di una voce (JSON canonico, chiavi ordinate): una voce di produzione cambiata dopo /use env sospende l'eccezione.
const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}` : JSON.stringify(v ?? null));
export const entryFingerprint = (e) => createHash("sha256").update(canon(e)).digest("hex");

// Istantanea di /use env: host delle altre voci (produzione per prima) e impronta di ogni voce di produzione.
// `previous` (istantanea già in sessione, stesso cliente): gli host si uniscono, una nuova /use env non ne libera nessuno.
export function reservedSnapshot(doc, envId, previous = null) {
  const entries = Array.isArray(doc?.environments) ? doc.environments.filter((e) => e && typeof e === "object") : [];
  const others = entries.filter((e) => e.id !== envId).sort((a, b) => (a.type === "prod" ? 0 : 1) - (b.type === "prod" ? 0 : 1));
  const hosts = [];
  const seen = new Set();
  const add = (host, env, type) => { if (host && !seen.has(host)) { seen.add(host); hosts.push({ host, env: String(env), type: typeof type === "string" ? type : null }); } };
  for (const e of others) for (const h of entryHosts(e)) add(h, e.id, e.type);
  if (validSnapshot(previous)) for (const h of previous.hosts) add(h.host, h.env, h.type);
  const prod = entries.filter((e) => e.type === "prod").map((e) => ({ id: String(e.id), sha256: entryFingerprint(e) }));
  return { hosts, prod, taken_at: new Date().toISOString() };
}

export function validSnapshot(s) {
  return !!s && typeof s === "object" && Array.isArray(s.hosts) && Array.isArray(s.prod)
    && s.hosts.every((h) => h && typeof h.host === "string" && h.host && typeof h.env === "string")
    && s.prod.every((p) => p && typeof p.id === "string" && typeof p.sha256 === "string" && /^[0-9a-f]{64}$/.test(p.sha256));
}

// Dominio registrabile, approssimato senza la Public Suffix List (nessuna dipendenza nuova): le ultime due etichette, tre
// quando le ultime due sono un suffisso a due livelli comune (co.uk, com.br, com.au, co.jp, …). Basta allo scopo: due host
// nello stesso dominio registrabile sono con ogni probabilità dello stesso fornitore, quindi un altro tenant.
const TWO_LEVEL = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "ltd.uk", "plc.uk", "me.uk", "net.uk",
  "com.br", "net.br", "org.br", "gov.br", "com.au", "net.au", "org.au", "edu.au", "gov.au",
  "co.jp", "ne.jp", "or.jp", "ac.jp", "go.jp", "co.nz", "org.nz", "net.nz", "co.za", "org.za",
  "com.mx", "com.ar", "com.co", "com.pe", "com.tr", "com.cn", "com.hk", "com.tw", "com.sg", "com.my",
  "co.in", "co.kr", "co.il", "co.id", "co.th", "com.pl", "com.es", "com.pt", "gov.it", "edu.it",
]);
export function registrableDomain(host) {
  const labels = String(host ?? "").toLowerCase().replace(/\.$/, "").split(".").filter(Boolean);
  if (labels.length <= 2) return labels.join(".");
  const n = TWO_LEVEL.has(labels.slice(-2).join(".")) ? 3 : 2;
  return labels.slice(-n).join(".");
}

// Nomi di rete locale (nessuna risoluzione DNS): localhost e *.localhost (RFC 6761), nomi senza punto, i suffissi usati
// nelle reti interne .local (mDNS), .internal, .lan, .corp e home.arpa (RFC 8375).
const LOCAL_SUFFIX = /(^|\.)(localhost|local|internal|lan|corp|home\.arpa)$/;
export const isLocalName = (host) => { const h = String(host ?? "").toLowerCase().replace(/\.$/, ""); return !h.includes(".") || LOCAL_SUFFIX.test(h); };
