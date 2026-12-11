// Parti comuni dei guard del browser (K5, FAIL-CLOSED): contesto, classificazione,
// allow-list degli host dell'ambiente DICHIARATO (§51.2), integrità dei file di
// configurazione copiati in session.env da `use env`.
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, isAbsolute, join } from "node:path";
import { guardContext, denyAudited } from "./common.mjs";
import { allows } from "../policy.mjs";
import { resolveTarget, subset } from "../paths.mjs";
import { classify, isBrowserTool, normalizeHost, OUTPUT_KEYS, DEVTOOLS_WRITES, devtoolsWritePath } from "../browser-tools.mjs";
import { YAML } from "../lazy-yaml.mjs";
import { CUSTOMER_RE } from "../workspace.mjs";
import { validSnapshot, entryHosts, entryFingerprint, registrableDomain, isLocalName } from "../reserved-hosts.mjs";
import { resolveUndeclared } from "../host-resolve.mjs";

// Come `guarded` di common.mjs ma sul predicato isBrowserTool (tool_name
// ricontrollato qui: la semantica dei matcher non è verificata). Workspace non
// JVC ⇒ nessuna opinione; qualunque eccezione risale a runHook ⇒ deny.
export function browserGuarded(guard, fn) {
  return (input, env = process.env) => {
    if (!isBrowserTool(String(input.tool_name ?? ""))) return null;
    const ctx = guardContext(input, env);
    if (!ctx.jvc) return null;
    ctx.call = classify(ctx.tool, ctx.ti);
    ctx.actions = ctx.call.actions ?? [ctx.call];
    const no = (reason) => denyAudited(ctx, guard, reason);
    return fn(ctx, no);
  };
}

const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const readText = (f) => { try { return readFileSync(f, "utf8"); } catch (err) { if (err.code === "ENOENT") return null; throw err; } };

// L'ambiente dichiarato e la sua integrità → { env } | { reason }.
// environments.yaml (e remediation-scope.yaml, se `withRemediation`) devono
// essere quelli copiati da `use env`: cambiati o spariti ⇒ deny.
export function declaredEnv(ctx, { withRemediation = false } = {}) {
  if (!ctx.session) return { reason: "nessuna sessione con cliente attivo: /jaggaer-virtual-consultant:use customer <ID>, poi /jaggaer-virtual-consultant:use env <id>" };
  const env = ctx.session.env;
  if (!env) return { reason: noEnvReason(ctx) };
  const cfg = join(ctx.ws, "customers", ctx.customer, "config");
  const text = readText(join(cfg, "environments.yaml"));
  if (text == null) return { reason: `environments.yaml assente: l'ambiente dichiarato non è più verificabile (customers/${ctx.customer}/config/environments.yaml: lo ricrea workspace-manager, poi /jaggaer-virtual-consultant:use env ${env.id})` };
  if (sha(text) !== env.source_sha256) return { reason: `environments.yaml è cambiato dopo /use env: riesegui /jaggaer-virtual-consultant:use env ${env.id}` };
  if (withRemediation) {
    const r = readText(join(cfg, "remediation-scope.yaml"));
    const h = r == null ? null : sha(r);
    if (h !== (env.remediation_sha256 ?? null)) return { reason: `remediation-scope.yaml è cambiato dopo /use env: riesegui /jaggaer-virtual-consultant:use env ${env.id}` };
  }
  return { env };
}

// 10/12/2026 (punto 3 del piano velocità e stabilità: ogni diniego dice cosa fare): nessun ambiente dichiarato ⇒ il comando
// esatto con gli id di environments.yaml (letti solo qui, sul percorso del diniego), o chi crea il file se manca.
const ENV_ID = /^[\w.-]{1,40}$/;
function noEnvReason(ctx) {
  const file = `customers/${ctx.customer}/config/environments.yaml`;
  let ids = [];
  try {
    const text = readText(join(ctx.ws, file));
    if (text == null) return `nessun ambiente dichiarato e nessun ${file}: il manager invochi workspace-manager per crearlo, poi /jaggaer-virtual-consultant:use env <id> prima di usare il browser (§51.2)`;
    ids = (YAML.parse(text)?.environments ?? []).map((e) => e?.id).filter((id) => typeof id === "string" && ENV_ID.test(id)).slice(0, 12);
  } catch { ids = []; }
  return `nessun ambiente dichiarato: /jaggaer-virtual-consultant:use env <id>${ids.length ? ` (ambienti dichiarati: ${ids.join(", ")})` : ""} prima di usare il browser (§51.2)`;
}

// 28/10/2026 (file di ambiente scrivibili dagli agenti): environments.yaml o remediation-scope.yaml cambiati dopo `use env`
// ⇒ si ricarica la voce dello stesso ambiente (hooks/lib/env-refresh.mjs) invece di negare; ogni altro motivo resta.
const CHANGED = /è cambiato dopo \/use env/;
export async function declaredEnvFresh(ctx, opts = {}) {
  const r = declaredEnv(ctx, opts);
  if (r.env || !CHANGED.test(r.reason ?? "")) return r;
  const { refreshEnv } = await import("../env-refresh.mjs");
  const f = await refreshEnv({ ws: ctx.ws, customer: ctx.customer, sessionFile: ctx.sessionFile, session: ctx.session });
  if (f.env) ctx.session = { ...ctx.session, env: f.env };
  return f;
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const allowList = (env) => (env.allowed_hosts ?? []).map((h) => {
  const n = normalizeHost(h);
  const i = n.lastIndexOf(":");
  return i > 0 && /^\d+$/.test(n.slice(i + 1)) ? { host: n.slice(0, i), port: n.slice(i + 1) } : { host: n, port: "" };
});

// Un URL è raggiungibile nell'ambiente dichiarato? → null (sì) o il motivo del no.
// WHATWG URL: schema http(s), niente userinfo, niente IP letterali, host uguale a
// una voce di allowed_hosts (minuscolo, punto finale tolto, IDN in punycode),
// porta non di default solo se dichiarata.
// 10/12/2026 (punto 3; replay: 281 dinieghi «host non dichiarato» nel profilo standard): il motivo dice come rimediare —
// fuori produzione l'host si aggiunge ad allowed_hosts (workspace-manager; i guard ricaricano l'ambiente da soli,
// hooks/lib/env-refresh.mjs), in produzione lo decide l'utente (env-refresh non adotta host nuovi in prod).
// `customer` (facoltativo) per il percorso esatto del file; `remedy: false` per il solo motivo.
export function hostRemedy(host, env, customer = null) {
  const file = customer ? `customers/${customer}/config/environments.yaml` : "environments.yaml del cliente";
  // 11/12/2026 (punti aperti, punto 8, decisione dell'utente): in sandbox e pre-produzione verificate gli host non dichiarati
  // non si negano più (policy-profiles.json, host_non_dichiarati); il diniego resta in produzione e con un ambiente non verificato
  if (env.type === "prod") return `In produzione gli host non dichiarati restano negati (un host sbagliato può portare dati reali fuori dal tenant) e li decide l'utente: se l'host serve (SSO, CDN), chiedigli di aggiungere "${host}" ad allowed_hosts dell'ambiente ${env.id} in ${file} e di ripetere /jaggaer-virtual-consultant:use env ${env.id}`;
  const verify = (env.type === "sandbox" || env.type === "preprod") && env.verified !== true
    ? `; oppure verifica l'ambiente con env-check: con l'impronta verificata, in sandbox e preprod, gli host non dichiarati non si negano` : "";
  return `Se l'host serve (SSO, CDN): aggiungi "${host}" ad allowed_hosts dell'ambiente ${env.id} in ${file} (lo fa workspace-manager; i guard ricaricano l'ambiente da soli), poi ripeti la navigazione${verify}`;
}
// 11/12/2026 (punti aperti, punto 8, e correzioni della revisione di sicurezza): contesto dell'eccezione host_non_dichiarati
// → { reserved: Map host → { id, type, otherCustomer } } oppure { suspended: motivo } (fail-closed: il diniego dell'host non
// dichiarato torna attivo). Riservati: l'istantanea presa da /use env (session.env.reserved, in session.json che i guard
// proteggono) unita alle altre voci di environments.yaml del cliente e a tutti gli environments.yaml degli altri clienti del
// workspace (customers/*/config/). Sospesa se l'istantanea manca, se environments.yaml del cliente non si legge, se una voce
// di produzione dell'istantanea è cambiata o sparita, o se il file di un altro cliente non si legge. Una sessione di sandbox
// su una pagina del tenant di produzione sfuggirebbe a guard-production (vale solo con session.env.type = prod): è proprio
// la produzione che la decisione dell'utente protegge.
export function undeclaredContext(ctx, env) {
  const snap = env.reserved;
  if (!validSnapshot(snap)) return { suspended: `manca l'istantanea degli host riservati in session.json (ambiente dichiarato prima dell'11/12/2026): riesegui /jaggaer-virtual-consultant:use env ${env.id}` };
  const parse = (file) => { const text = readText(file); return text == null ? undefined : YAML.parse(text); };
  let entries;
  try {
    const doc = parse(join(ctx.ws, "customers", ctx.customer, "config", "environments.yaml"));
    entries = Array.isArray(doc?.environments) ? doc.environments.filter((e) => e && typeof e === "object") : null;
  } catch { entries = null; }
  if (!entries) return { suspended: "environments.yaml del cliente non si legge" };
  for (const p of snap.prod) {
    const live = entries.find((e) => String(e.id) === p.id);
    if (!live || live.type !== "prod" || entryFingerprint(live) !== p.sha256) return { suspended: `la voce di produzione ${p.id} di environments.yaml è cambiata o manca rispetto a /use env (la produzione la dichiara l'utente; poi /jaggaer-virtual-consultant:use env ${env.id})` };
  }
  const reserved = new Map();
  for (const h of snap.hosts) reserved.set(h.host, { id: h.env, type: h.type, otherCustomer: false });
  for (const e of entries) if (String(e.id) !== env.id) for (const h of entryHosts(e)) if (!reserved.has(h)) reserved.set(h, { id: String(e.id), type: typeof e.type === "string" ? e.type : null, otherCustomer: false });
  let dirs;
  try { dirs = readdirSync(join(ctx.ws, "customers"), { withFileTypes: true }); } catch { return { suspended: "la cartella customers/ del workspace non si legge" }; }
  for (const d of dirs) {
    if (!d.isDirectory() || d.name === ctx.customer || !CUSTOMER_RE.test(d.name)) continue;
    let doc;
    try { doc = parse(join(ctx.ws, "customers", d.name, "config", "environments.yaml")); } catch { return { suspended: "l'environments.yaml di un altro cliente del workspace non si legge" }; }
    if (doc == null) continue;
    if (!Array.isArray(doc.environments)) return { suspended: "l'environments.yaml di un altro cliente del workspace non si legge" };
    for (const e of doc.environments) for (const h of entryHosts(e)) if (!reserved.has(h)) reserved.set(h, { otherCustomer: true });
  }
  return { reserved };
}

// Eccezione host_non_dichiarati per un host ASSENTE da allowed_hosts → { allow } | { reason } | { suspended }. Restano negati
// i nomi di rete locale e le porte non predefinite (prima di ogni lettura di file), gli host riservati (il motivo nomina
// l'ambiente o dice che è di un altro cliente) e gli host nello stesso dominio registrabile di un host dell'ambiente (con ogni
// probabilità un altro tenant dello stesso fornitore); con l'eccezione sospesa vale il diniego dell'host non dichiarato.
// Ultimo controllo, solo se tutto il resto ammette: l'host si risolve e ogni indirizzo deve essere pubblico (host-resolve.mjs:
// un nome pubblico che punta a 127.0.0.1, 169.254.169.254 o alla rete aziendale aggirerebbe il blocco dei nomi locali).
function undeclaredVerdict(host, port, env, context, { customer, remedy }) {
  const fix = (h) => (remedy ? `. ${hostRemedy(h, env, customer)}` : "");
  if (isLocalName(host)) return { reason: `host di rete locale non ammesso: ${host} (localhost, nomi senza punto, .local, .internal, .lan, .corp e home.arpa restano negati anche in sandbox e preprod se non sono in allowed_hosts)${fix(host)}` };
  if (port) return { reason: `porta non predefinita verso un host non dichiarato: ${host}:${port} (fuori da allowed_hosts solo le porte predefinite di http e https)${fix(`${host}:${port}`)}` };
  const c = context();
  const other = c.reserved?.get(host);
  if (other?.otherCustomer) return { reason: `host riservato: ${host} è dichiarato per un altro cliente del workspace e non si raggiunge da questa sessione${remedy ? " (non si aggira aggiungendolo ad allowed_hosts: serve una sessione su quel cliente, la decide l'utente)" : ""}` };
  if (other) return { reason: `host di un altro ambiente del cliente: ${host} (dichiarato per l'ambiente ${other.id}, la sessione è sull'ambiente ${env.id})${remedy ? `. Per lavorarci serve /jaggaer-virtual-consultant:use env ${other.id}${other.type === "prod" ? " (la produzione la dichiara l'utente)" : ""}` : ""}` };
  const dom = registrableDomain(host);
  const own = new Set([...allowList(env).map((e) => e.host), ...entryHosts({ base_url: env.base_url })].map(registrableDomain));
  if (own.has(dom)) return { reason: `host non dichiarato nello stesso dominio dell'ambiente (${dom}): ${host}; con ogni probabilità è un altro tenant, quindi resta negato anche in sandbox e preprod${fix(host)}` };
  if (c.suspended) return { suspended: c.suspended };
  const d = resolveUndeclared(host);
  if (!d.ok) return { reason: `${d.reason}: fuori da allowed_hosts un host deve risolvere solo su indirizzi pubblici (rete locale, IP privati, loopback e link-local restano negati anche in sandbox e preprod)${fix(host)}` };
  return { allow: true };
}

// `undeclaredOk` (11/12/2026, punti aperti, punto 8: capacità host_non_dichiarati della policy, decisione dell'utente):
// funzione → undeclaredContext, chiamata solo se serve. Vale per un host del tutto assente da allowed_hosts (un host dichiarato
// con un'altra porta resta negato); schemi non http(s), credenziali nell'URL e IP letterali restano negati comunque.
export function urlRefusal(raw, env, { customer = null, remedy = true, undeclaredOk = null } = {}) {
  if (typeof raw !== "string" || !raw.trim()) return "URL mancante o non valido";
  let u;
  try { u = new URL(raw.trim()); } catch { return `URL non valido (serve un URL assoluto http/https): ${String(raw).slice(0, 120)}`; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return `schema non ammesso: ${u.protocol} (solo http/https verso host dichiarati)`;
  if (u.username || u.password) return `URL con credenziali (userinfo) negato: ${u.host}`;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return "URL senza host";
  if (host.startsWith("[") || IPV4.test(host)) return `IP letterale non ammesso: ${host}`;
  const declared = allowList(env);
  const ok = declared.some((e) => e.host === host && e.port === (u.port ?? ""));
  if (ok) return null;
  const sameHost = declared.some((e) => e.host === host);
  let suspended = null;
  if (!sameHost && typeof undeclaredOk === "function") {
    const v = undeclaredVerdict(host, u.port ?? "", env, undeclaredOk, { customer, remedy });
    if (v.allow) return null;
    if (v.reason) return v.reason;
    suspended = v.suspended;
  }
  if (sameHost) return `porta non dichiarata: ${host}:${u.port} (ambiente ${env.id})${remedy ? `. ${hostRemedy(`${host}:${u.port}`, env, customer)}` : ""}`;
  return `host non dichiarato: ${host} (ambiente ${env.id}; allowed_hosts: ${env.allowed_hosts.join(", ")}${suspended ? `; eccezione di sandbox e preprod sospesa: ${suspended}` : ""})${remedy ? `. ${hostRemedy(host, env, customer)}` : ""}`;
}

// Script nella pagina (giro di correzione 1, I1): negati senza denylist dove la policy non concede script_nella_pagina —
// con un piano attivo, nelle modalità diverse dall'esplorazione e in produzione; in esplorazione (sandbox e pre-produzione,
// senza piano) sono ammessi (28/10/2026). 11/12/2026: il motivo lo dice, prima diceva «in ogni ambiente».
// La lettura passa da snapshot / read_page / get_page_text.
export const SCRIPT_DENIED = "script nella pagina (evaluate_script, javascript_tool, browser_evaluate, run_code, initScript) negati con un piano attivo, nelle modalità diverse dall'esplorazione e in produzione: per leggere usa take_snapshot, read_page o get_page_text; in esplorazione (ESPLORA SANDBOX / ESPLORA PREPROD) sono ammessi";

// File scritti dal server MCP (filePath, filename, outputDirPath, …): solo nelle
// cartelle di lavoro del cliente attivo (sessione, evidenze, run), mai su file
// di stato, registro delle approvazioni, audit o conoscenza.
const OUTPUT_OK = (c, sid) => [`customers/${c}/.sessions/${sid}/**`, `customers/${c}/evidence/**`, `customers/${c}/runs/**`].map((x) => x.toLowerCase());
const OUTPUT_NO = /(^|\/)(session\.json|approvals\.jsonl|invocations\.jsonl|current-session|compact-summary\.md|[^/]*\.lock)$|(^|\/)blackboard(\/|$)/;
// WP07 giro 3: il server ripete il nome del file nel risultato (prima del marcatore di pagina): mai a capo o controlli
const OUTPUT_CONTROL = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;

// 11/12/2026 (punti aperti, punto 2): dove @playwright/mcp scrive un nome RELATIVO (codice dei server nella cache di npx).
// 0.0.41, quella del plugin (.mcp.json, senza --output-dir): playwright/lib/mcp/browser/config.js, outputDir() =
// <prima radice MCP del client>/.playwright-mcp (altrimenti la cartella temporanea) e resolveFile() = path.resolve(outputDir,
// nome), rifiutando ciò che ne esce: un nome relativo, anche "customers/<C>/.sessions/…", finisce sotto .playwright-mcp.
// 0.0.86 (@latest): playwright-core/lib/coreBundle.js, workspaceFile() = path.resolve(<prima radice>, nome); alcuni file
// vanno sotto <radice>/.playwright-mcp. La prima radice è quella che Claude Code risponde a roots/list (non documentata: la
// cwd o il workspace). Prima il guard risolveva i relativi rispetto alla cwd e consentiva una scrittura fuori dalla sessione.
// Ora prova ogni base possibile e vuole che TUTTE diano un posto ammesso: per il server del plugin le .playwright-mcp, per gli
// altri server Playwright (versione ignota) anche le radici. I percorsi assoluti si risolvono come prima.
const OWN_PLAYWRIGHT = "mcp__plugin_jaggaer-virtual-consultant_playwright";
function playwrightOf(ctx, a) {
  if ((a?.family ?? ctx.call?.family) !== "playwright") return null;
  return { own: (a?.server ?? ctx.call?.server) === OWN_PLAYWRIGHT };
}
function playwrightBases(ctx, own) {
  const roots = [...new Set([ctx.cwd, ctx.ws].filter((r) => typeof r === "string" && r))];
  return [...roots.map((r) => join(r, ".playwright-mcp")), ...(own ? [] : roots)];
}

// Dove scriverebbe il server un file di output → { place, error?, relative? }: "invalid" (vuoto o non risolvibile), "control"
// (caratteri di controllo), "outside" (fuori dalle cartelle di lavoro della sessione o senza cliente/sessione), "state"
// (dentro, ma su un file di stato: decisione di sicurezza, mai corretta), "ok". `pw` (playwrightOf): nome relativo di
// Playwright ⇒ tutte le basi possibili del server (relative: true).
function placeOf(ctx, raw, pw = null) {
  if (typeof raw !== "string" || !raw.trim()) return { place: "invalid" };
  if (OUTPUT_CONTROL.test(raw)) return { place: "control" };
  const rel = !!pw && !isAbsolute(raw.replace(/\\/g, "/"));
  const rels = [];
  let unresolved = false;
  for (const cwd of rel ? playwrightBases(ctx, pw.own) : [ctx.cwd]) {
    let T;
    try { T = resolveTarget(raw, { cwd, ws: ctx.ws }); } catch (err) { return { place: "invalid", error: err.message }; }
    if (T.ws.size === 0) unresolved = true;
    rels.push(...T.ws);
  }
  if (!ctx.customer || !ctx.sid || unresolved || !rels.every((p) => OUTPUT_OK(ctx.customer, ctx.sid).some((g) => subset(p, g)))) return { place: "outside", relative: rel };
  return rels.some((p) => OUTPUT_NO.test(p)) ? { place: "state" } : { place: "ok" };
}
export const outputPlace = (ctx, raw) => placeOf(ctx, raw).place;

// 10/12/2026 (punto 2 del piano velocità e stabilità): nome del file nella cartella snapshots/ della sessione — il nome
// breve dell'originale con i caratteri insoliti sostituiti; take_snapshot di DevTools con .txt (l'estensione che il server
// impone e che observe-append legge).
export function fixedName(raw, op, now = Date.now()) {
  let name = basename(String(raw).replace(/\\/g, "/")).replace(/[^\w.\- ]/g, "_").replace(/^[. ]+/, "");
  if (!name || name.length > 120) name = `${op}-${now}`;
  if (op === "take_snapshot") name = `${name.replace(/\.[^.]*$/, "") || `${op}-${now}`}.txt`;
  return name;
}

// 11/12/2026 (punti aperti, punto 1): percorso corretto di un parametro di output di Chrome DevTools nella cartella snapshots/
// della sessione → assoluto | null. Il nome è quello breve dell'originale (fixedName) con l'estensione che il server imporrebbe
// (browser-tools.mjs, DEVTOOLS_WRITES): l'input corretto nomina esattamente il file che il server scrive. outputDirPath ⇒ la
// cartella stessa (il server vi scrive report.json e report.html). Estensione rifiutata dal server (screencast) ⇒ null.
export const sessionSnapshotsDir = (ctx) => join(ctx.ws, "customers", ctx.customer, ".sessions", ctx.sid, "snapshots");
export function fixedTarget(ctx, op, key, raw, ti = ctx.ti) {
  if (!ctx.customer || !ctx.sid || typeof raw !== "string") return null;
  const dir = sessionSnapshotsDir(ctx);
  if (key === "outputDirPath") return dir;
  const to = join(dir, fixedName(raw, op));
  if (!Object.hasOwn(DEVTOOLS_WRITES, op) || !Object.hasOwn(DEVTOOLS_WRITES[op], key)) return to;
  const w = devtoolsWritePath(op, key, { ...ti, [key]: to });
  return typeof w === "string" ? w : null;
}

// Chiamata corretta ESATTA per un file di output fuori dalla sessione (una sola azione, DevTools o Playwright) → testo |
// null. Percorso assoluto nella cartella snapshots/. 11/12/2026 (punti aperti, punto 2): server Playwright del plugin ⇒ null
// (0.0.41 scrive solo sotto la sua .playwright-mcp e rifiuta gli assoluti fuori da essa: nessuna chiamata Playwright scrive
// nella sessione); altri server Playwright ⇒ assoluto (un relativo dipende dalla versione e dalla radice MCP, vedi placeOf).
export function correctedOutputCall(ctx, a, raw) {
  if (!a || ctx.call?.actions || (a.tool != null && a.tool !== ctx.call?.tool)) return null;   // mai nei lotti
  const family = a.family ?? ctx.call?.family;
  if ((family !== "chrome-devtools" && family !== "playwright") || !ctx.customer || !ctx.sid) return null;
  const key = OUTPUT_KEYS.find((k) => ctx.ti[k] === raw);
  if (!key) return null;
  let to = fixedTarget(ctx, a.op, key, raw);
  if (!to || outputPlace(ctx, to) !== "ok") return null;
  if (family === "playwright" && playwrightOf(ctx, a)?.own) return null;
  const call = `${ctx.tool} ${JSON.stringify({ ...ctx.ti, [key]: to })}`;
  return call.length <= 600 ? call : null;
}

// `a` (facoltativa): l'azione classificata, per scrivere nel motivo la chiamata corretta esatta.
export function outputRefusal(ctx, outputs, a = null) {
  const pw = playwrightOf(ctx, a);
  for (const raw of outputs ?? []) {
    const { place, error, relative: rel } = placeOf(ctx, raw, pw);
    if (place === "ok") continue;
    if (place === "invalid") return error ? `percorso di output negato: ${error}` : "percorso di output non valido";
    if (place === "control") return `nome del file di output con caratteri di controllo o separatori di riga: ${JSON.stringify(raw)}`;
    // 18/11/2026 (ciclo di bug fixing): il motivo dice la cartella ASSOLUTA da usare (nelle sessioni reali l'agente scriveva
    // lo snapshot nella sua cartella temporanea, con il nome breve 8.3, e il motivo con <C>/<sid> non bastava a correggersi);
    // 10/12/2026 (punto 3): se si può, anche la chiamata corretta esatta. 11/12/2026 (punti aperti, punto 2): Playwright del
    // plugin ⇒ nessuna chiamata Playwright (0.0.41 scrive solo nella sua cartella di output): ometti filename o Chrome DevTools;
    // altri server Playwright con un nome relativo ⇒ si spiega dove lo salverebbero e si chiede un assoluto.
    const fix = place === "outside" ? correctedOutputCall(ctx, a, raw) : null;
    const session = !!(ctx.customer && ctx.sid);
    const generic = session ? `; usa un percorso assoluto in ${sessionSnapshotsDir(ctx)} (take_snapshot) o altrove in ${join(ctx.ws, "customers", ctx.customer, ".sessions", ctx.sid)}, con il nome lungo delle cartelle (niente nomi brevi 8.3 né collegamenti)` : "";
    const where = pw?.own
      ? `; il server Playwright del plugin (@playwright/mcp 0.0.41) salva ogni file nella sua cartella di output (.playwright-mcp sotto la radice del progetto, anche i nomi relativi) e rifiuta i percorsi fuori da essa: ometti filename (il contenuto torna nella risposta)${session ? ` oppure usa take_screenshot o take_snapshot di Chrome DevTools con filePath in ${sessionSnapshotsDir(ctx)}` : ""}`
      : pw
        ? `${rel ? "; Playwright salva i nomi relativi sotto la sua cartella di output (.playwright-mcp) o sotto la radice del progetto, secondo la versione, non rispetto alla cwd" : ""}${fix ? "" : generic}`
        : generic;
    return `il server del browser scriverebbe un file fuori dalle cartelle di lavoro della sessione (customers/<C>/.sessions/<sid>/, evidence/, runs/) o su un file di stato: ${raw}${where}${fix ? `; ripeti la chiamata così: ${fix}` : ""}`;
  }
  return null;
}

// 11/12/2026 (punti aperti, punto 1): il file che chrome-devtools-mcp scrive DAVVERO (estensione sostituita dal server,
// browser-tools.mjs `writes`) deve stare anch'esso nelle cartelle di lavoro e non essere un file di stato: una trace
// "…/.sessions/<sid>/session.txt" scriverebbe session.json. Mai corretto (è una decisione di sicurezza come i file di stato).
export function writesRefusal(ctx, a) {
  for (const w of a?.writes ?? []) {
    const { place, error } = placeOf(ctx, w);
    if (place === "ok") continue;
    if (place === "invalid") return error ? `percorso di output negato: ${error}` : "percorso di output non valido";
    return `il server del browser sostituisce l'estensione del file chiesto e scriverebbe ${w}, fuori dalle cartelle di lavoro della sessione o su un file di stato: usa un altro nome di file${ctx.customer && ctx.sid ? ` in ${sessionSnapshotsDir(ctx)}` : ""}`;
  }
  return null;
}

// 10/12/2026 (punto 2): l'input corretto dal pre-dispatch porta qui il percorso originale (proprietà simbolo: non arriva mai
// dal JSON di Claude Code), perché il marcatore di take_snapshot lo ricordi (observe-append, se PostToolUse riceve l'input
// originale invece di quello corretto).
export const CORRECTED_FROM = Symbol("jvc.correctedFrom");

// 10/12/2026 (punto 3; replay: 2131 dinieghi «URL ignoto» a cascata): la chiamata di navigazione esatta della stessa famiglia
// verso l'URL di base dell'ambiente (o il primo host dichiarato), nella scheda dell'azione se la famiglia la nomina → testo | null.
export function navigateCall(ctx, a, env) {
  const server = a?.server ?? ctx.call?.server;
  const family = a?.family ?? ctx.call?.family;
  const host = (env?.allowed_hosts ?? []).find((h) => typeof h === "string" && h);
  const url = typeof env?.base_url === "string" && env.base_url ? env.base_url : host ? `https://${host}` : null;
  if (!server || !url) return null;
  const tab = a?.tab != null && /^\d+$/.test(String(a.tab)) ? Number(a.tab) : null;
  if (family === "chrome-devtools") return `${server}__navigate_page ${JSON.stringify({ type: "url", url, ...(tab != null ? { pageId: tab } : {}) })}`;
  if (family === "playwright") return `${server}__browser_navigate ${JSON.stringify({ url })}`;
  if (family === "claude-browser") return `${server}__navigate ${JSON.stringify({ url, ...(tab != null ? { tabId: tab } : {}) })}`;
  return null;
}

export { normalizeHost };

// WP08 — decisione vincolante del controllore su WP07 (sicurezza): la famiglia del browser di Claude (Claude in Chrome,
// Claude Browser) assegna ref a elementi che non stampa (read_page troncato o profondo, find), quindi il legame
// ref ↔ SEL non è mai affidabile per lei. Fuori dalla sandbox (preprod, prod, dev e ogni tipo diverso da "sandbox")
// ogni sua azione CON EFFETTO (click, testo, tasti, trascinamento, form_input, upload, script, strumenti non
// classificati, batch che ne contiene una) è negata; letture e navigazione restano ammesse ovunque.
const EFFECT_KINDS = new Set(["input", "click", "upload", "script", "other"]);
const effectful = (a) => EFFECT_KINDS.has(a.kind) || (a.kind === "dialog" && a.submits) || a.submits === true;
export function claudeEffectRefusal(ctx, envType) {
  if (envType === "sandbox") return null;
  // 19/11/2026 (decisione dell'utente: «in prep non vogliamo più blocchi sui click solo sulle cancellazioni»): in esplorazione
  // senza piano (sandbox o pre-produzione) anche il browser di Claude agisce; cancellazioni e caricamenti li nega lo stesso
  // guard dell'esplorazione per tutte le famiglie. Produzione e piani attivi restano come da WP08.
  if (allows(ctx.session, "browser_claude_fuori_sandbox", envType)) return null;
  const bad = (ctx.actions ?? []).find((a) => (a.family ?? ctx.call?.family) === "claude-browser" && effectful(a));
  if (!bad) return null;
  return `azione con effetto del browser di Claude (${bad.op ?? ctx.tool}${bad.action ? ` ${bad.action}` : ""}) negata in ${envType ? `ambiente ${envType}` : "ambiente ignoto"}: `
    + "questa famiglia assegna ref a elementi che non mostra, il legame con il SEL del passo non è verificabile. Fuori dalla sandbox i passi con effetto si eseguono con Chrome DevTools MCP (o Playwright); letture e navigazione con il browser di Claude restano ammesse";
}
