// Risoluzione DNS degli host non dichiarati (11/12/2026, revisione di sicurezza della capacità host_non_dichiarati).
// Il blocco dei nomi di rete locale guarda solo il nome: un nome pubblico che risolve su un indirizzo privato
// (127.0.0.1.nip.io, un dominio che punta a 169.254.169.254 o alla rete aziendale) lo aggirerebbe. Prima di ammettere un
// host fuori da allowed_hosts lo si risolve e si nega se UNO qualunque degli indirizzi è locale, privato o riservato;
// risoluzione fallita o scaduta ⇒ diniego (fail-closed). I guard sono sincroni: la ricerca gira in un processo node figlio
// (spawnSync, senza shell), e solo per gli host non dichiarati — quelli di allowed_hosts non arrivano qui.
// Limiti dichiarati: il DNS può cambiare risposta dopo il controllo (rebinding) e il browser può risolvere diversamente
// (proxy aziendale, DNS proprio); il controllo chiude il caso semplice, non sostituisce un blocco a livello di rete.
import { spawnSync } from "node:child_process";

const LOOKUP = "require('node:dns').lookup(process.argv[process.argv.length-1],{all:true,verbatim:true},(e,a)=>{process.stdout.write(JSON.stringify(e?{error:String(e.code||e.message||e)}:{addrs:a.map((x)=>x.address)}))})";

const V4_BLOCKS = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
const v4num = (s) => {
  const p = String(s).split(".");
  if (p.length !== 4 || p.some((x) => !/^\d{1,3}$/.test(x) || Number(x) > 255)) return null;
  return p.reduce((n, x) => n * 256 + Number(x), 0);
};
const V4_RANGES = V4_BLOCKS.map(([a, bits]) => { const base = v4num(a); const size = 2 ** (32 - bits); return [base, base + size - 1]; });
const privateV4 = (n) => V4_RANGES.some(([lo, hi]) => n >= lo && n <= hi);

// IPv6 → 8 gruppi da 16 bit (null se non valido); accetta la coda IPv4 puntata e lo zone id (%eth0).
function v6groups(s) {
  let a = String(s).toLowerCase().replace(/%.*$/, "");
  const tail = a.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (tail) {
    const n = v4num(tail[1]);
    if (n == null) return null;
    a = a.slice(0, -tail[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = a.split("::");
  if (halves.length > 2) return null;
  const part = (x) => (x ? x.split(":") : []);
  const head = part(halves[0]); const rest = halves.length === 2 ? part(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const all = [...head, ...Array(fill).fill("0"), ...rest];
  if (all.length !== 8 || all.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return all.map((g) => parseInt(g, 16));
}

// true se l'indirizzo (IPv4 o IPv6, anche IPv4 incapsulato) è locale, privato, riservato o non valido.
export function privateAddress(addr) {
  const n4 = v4num(addr);
  if (n4 != null) return privateV4(n4);
  const g = v6groups(addr);
  if (!g) return true;
  const embedded = (hi, lo) => privateV4(hi * 65536 + lo);
  // IPv6 per lista ammessa: pubblico solo dentro 2000::/3 (unicast globale), con le eccezioni sotto; fuori ⇒ locale, salvo
  // l'IPv4 incapsulato riconosciuto (::ffff:a.b.c.d e NAT64 64:ff9b::/96), che vale per l'indirizzo IPv4 che contiene.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return embedded(g[6], g[7]); // ::ffff:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return embedded(g[6], g[7]); // NAT64 /96
  if ((g[0] & 0xe000) !== 0x2000) return true; // fuori da 2000::/3: ::, ::1, ::a.b.c.d, 64:ff9b:1::/48, ULA, link-local, multicast…
  if (g[0] === 0x2001 && g[1] === 0x0000) return true; // Teredo (IPv4 offuscato)
  if ((g[0] === 0x2001 && g[1] === 0x0db8) || (g[0] === 0x3fff && g[1] < 0x1000)) return true; // documentazione (2001:db8::/32, 3fff::/20)
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0010) return true; // ORCHID 2001:10::/28
  if (g[0] === 0x2002) return embedded(g[1], g[2]); // 6to4
  return false;
}

// Tabella DNS finta solo dentro `node --test` (NODE_TEST_CONTEXT, che Claude Code non imposta): JVC_TEST_DNS è un JSON
// { "<host>": ["<indirizzo>", …], "*": [...] }; host assente e niente "*" ⇒ ENOTFOUND. Fuori dai test non conta.
function testLookup() {
  const raw = process.env.JVC_TEST_DNS;
  if (!raw || !process.env.NODE_TEST_CONTEXT) return null;
  let map;
  try { map = JSON.parse(raw); } catch { return () => ({ error: "JVC_TEST_DNS non valido" }); }
  return (h) => { const a = Object.hasOwn(map, h) ? map[h] : map["*"]; return Array.isArray(a) && a.length ? { addrs: a } : { error: "ENOTFOUND" }; };
}

// → { ok: true, addrs } | { reason }. `lookup` sostituibile nei test.
export function resolveUndeclared(host, { timeoutMs = 3000, lookup = testLookup() } = {}) {
  let out;
  if (lookup) out = lookup(host);
  else {
    const r = spawnSync(process.execPath, ["-e", LOOKUP, "--", host], { encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 });
    if (r.error || r.status !== 0) return { reason: `risoluzione DNS di ${host} non riuscita${r.error?.code === "ETIMEDOUT" ? " (scaduta)" : ""}` };
    try { out = JSON.parse(r.stdout); } catch { return { reason: `risoluzione DNS di ${host} non leggibile` }; }
  }
  if (!out || out.error || !Array.isArray(out.addrs) || out.addrs.length === 0) return { reason: `host non risolvibile: ${host}${out?.error ? ` (${out.error})` : ""}` };
  const bad = out.addrs.find((a) => privateAddress(a));
  if (bad) return { reason: `${host} risolve su un indirizzo locale o privato (${bad})` };
  return { ok: true, addrs: out.addrs };
}
