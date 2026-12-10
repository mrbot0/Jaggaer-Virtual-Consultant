// scripts/admin/plugin-drift.mjs — il plugin in uso è l'ultimo disponibile? (doctor plugin-version e SessionStart)
// 10/12/2026 (punto 10 del piano velocità/stabilità): una sessione ha girato col plugin installato 3.0.0 mentre il
// repository era alla 3.4.0, senza alcun avviso. Causa: pluginVersionStatus confronta la versione in uso con la copia del
// marketplace clonata da Claude Code (~/.claude/plugins/marketplaces/<mk>), che si aggiorna solo con l'aggiornamento
// automatico (spento per i marketplace di terze parti: https://code.claude.com/docs/en/plugins/loading.md, «When
// auto-update runs») o con `claude plugin marketplace update`: ferma al 30/10, era anch'essa 3.0.0 ⇒ verde.
// Qui, oltre a quel confronto:
//  - checkout: il workspace sta dentro un checkout del plugin (<dir>/plugin/.claude-plugin/plugin.json con lo stesso nome,
//    risalendo al più 5 livelli: <repo>/knowledge) con una versione più nuova di quella in uso;
//  - marketplace fermo: lastUpdated in known_marketplaces.json più vecchio di 7 giorni ⇒ «non verificabile», col comando;
//  - gravità: manca una versione minore o maggiore ⇒ rosso; solo una patch ⇒ giallo. Con una versione più nuova certa
//    l'avviso è in evidenza (prominent: in testa al contesto di SessionStart e come systemMessage).
// Solo letture di pochi JSON piccoli; ogni file illeggibile vale «assente», mai un'eccezione.
import { readFileSync } from "node:fs";
import { join, resolve, dirname, relative, isAbsolute, sep } from "node:path";
import { homedir } from "node:os";
import { pluginVersionStatus, compareVersions, claudePluginsDir } from "../../hooks/lib/plugin-version.mjs";

const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const safe = (fn) => { try { return fn(); } catch { return null; } };
const DAY = 86400000;
export const STALE_DAYS = 7;
const UP_LEVELS = 5;
const RESTART = "poi riavvia Claude Code (o /reload-plugins nella sessione aperta)";

const triple = (v) => { const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? "").trim()); return m ? m.slice(1).map(Number) : null; };
// "red" se a `running` manca una versione minore o maggiore di `available`, "yellow" per una patch o una pre-release,
// null se `available` non è più nuova (o una delle due non è x.y.z)
export function driftSeverity(running, available) {
  const a = triple(running);
  const b = triple(available);
  if (!a || !b || compareVersions(available, running) !== 1) return null;
  return b[0] > a[0] || (b[0] === a[0] && b[1] > a[1]) ? "red" : "yellow";
}

const samePath = (a, b) => { const x = resolve(a); const y = resolve(b); return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y; };

// Checkout del plugin più vicino che contiene `ws` → { root, version } | null
export function enclosingCheckout(ws, name) {
  if (!ws) return null;
  let d = resolve(ws);
  for (let i = 0; i <= UP_LEVELS; i++) {
    const root = join(d, "plugin");
    const pj = readJson(join(root, ".claude-plugin", "plugin.json"));
    if (pj?.name === name && typeof pj.version === "string") return { root, version: pj.version };
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return null;
}

// Installazione registrata da Claude Code (installed_plugins.json) → { marketplace, scope } | null
function installedEntry(name, env) {
  const j = readJson(join(claudePluginsDir(env), "installed_plugins.json"));
  const plugins = j?.plugins && typeof j.plugins === "object" ? j.plugins : {};
  for (const [id, v] of Object.entries(plugins)) {
    const at = id.lastIndexOf("@");
    if (at <= 0 || id.slice(0, at) !== name) continue;
    const e = Array.isArray(v) ? v[0] : v;
    return { marketplace: id.slice(at + 1), scope: typeof e?.scope === "string" ? e.scope : null };
  }
  return null;
}

// Marketplace della copia in uso dal suo percorso: <plugins>/cache/<marketplace>/<plugin>/<versione>
function cacheMarketplace(plugin, env) {
  const r = relative(join(claudePluginsDir(env), "cache"), resolve(plugin));
  if (!r || r.startsWith("..") || isAbsolute(r)) return null;
  const parts = r.split(sep);
  return parts.length >= 3 ? parts[0] : null;
}

// lastUpdated (known_marketplaces.json) e aggiornamento automatico: prima extraKnownMarketplaces.<mk>.autoUpdate delle
// impostazioni utente, poi known_marketplaces.json (stesso ordine della documentazione di Claude Code)
function marketplaceState(mk, env) {
  const known = readJson(join(claudePluginsDir(env), "known_marketplaces.json"));
  const e = known && typeof known === "object" ? known[mk] : null;
  const cfg = env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : join(env.USERPROFILE || env.HOME || homedir(), ".claude");
  const s = readJson(join(cfg, "settings.json"))?.extraKnownMarketplaces?.[mk];
  const autoUpdate = typeof s?.autoUpdate === "boolean" ? s.autoUpdate : typeof e?.autoUpdate === "boolean" ? e.autoUpdate : null;
  const t = Date.parse(String(e?.lastUpdated ?? ""));
  return { lastMs: Number.isFinite(t) ? t : null, autoUpdate };
}

// variabili che spengono l'aggiornamento automatico dei plugin (FORCE_AUTOUPDATE_PLUGINS=1 lo riaccende)
function updatesDisabledBy(env) {
  if (env.FORCE_AUTOUPDATE_PLUGINS === "1") return null;
  return ["DISABLE_UPDATES", "DISABLE_AUTOUPDATER", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"].find((k) => env[k] && env[k] !== "0") ?? null;
}

function updateCommands(name, mk, scope) {
  const sc = scope && scope !== "user" ? ` --scope ${scope}` : "";
  return mk ? [`claude plugin marketplace update ${mk}`, `claude plugin update ${name}@${mk}${sc}`] : ["claude plugin marketplace update", `claude plugin update ${name}@<marketplace>${sc}`];
}

// → { status, running, integrity, available, detail, fix, commands: [...], prominent, checkout, marketplace, stale }
export function pluginDrift(plugin, { ws = null, env = process.env, now = new Date() } = {}) {
  let base;
  try { base = pluginVersionStatus(plugin, env); } catch (err) {
    base = { status: "yellow", running: null, integrity: null, available: [], detail: `versione del plugin non verificabile (${String(err?.message ?? err).slice(0, 160)})`, fix: null };
  }
  const name = readJson(join(plugin, ".claude-plugin", "plugin.json"))?.name ?? "jaggaer-virtual-consultant";
  const inst = safe(() => installedEntry(name, env));
  const mk = inst?.marketplace ?? safe(() => cacheMarketplace(plugin, env)) ?? base.available?.[0]?.marketplace ?? null;
  const upd = updateCommands(name, mk, inst?.scope);
  const out = { ...base, commands: [], prominent: false, checkout: null, marketplace: mk, stale: null };
  const running = base.running;
  if (!running) return out;
  if (base.status === "red") return { ...out, commands: upd, prominent: true };   // plugin.json ≠ integrity.json
  const co = safe(() => enclosingCheckout(ws, name));
  const coSev = co && !samePath(co.root, plugin) ? driftSeverity(running, co.version) : null;
  const newer = (base.available ?? []).filter((c) => driftSeverity(running, c.version)).sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;
  const mkSev = newer ? driftSeverity(running, newer.version) : null;
  if (coSev || mkSev) {
    const detail = [newer ? `reinstalla il plugin: la copia in uso è ${running}, disponibile ${newer.version} (marketplace ${newer.marketplace})` : null,
      coSev ? `plugin in uso ${running}, ma il checkout ${co.root} che contiene il workspace ha la ${co.version}` : null].filter(Boolean).join("; ");
    const dev = coSev ? `claude --plugin-dir "${co.root}"` : null;
    const fix = `${upd.join(" e poi ")}, ${RESTART}${dev ? `; per usare subito il checkout (solo per la sessione avviata così): ${dev} — se la ${co.version} non è ancora sul ramo pubblicato del marketplace, l'aggiornamento dal marketplace non la porta` : ""}`;
    return { ...out, status: coSev === "red" || mkSev === "red" ? "red" : "yellow", detail, fix, commands: [...upd, ...(dev ? [dev] : [])], prominent: true, checkout: coSev ? co : null };
  }
  const st = mk ? safe(() => marketplaceState(mk, env)) : null;
  if (st?.lastMs != null) {
    const days = Math.floor((now.getTime() - st.lastMs) / DAY);
    if (days > STALE_DAYS) {
      const off = updatesDisabledBy(env);
      const auto = st.autoUpdate === true ? `aggiornamento automatico attivo${off ? ` ma spento da ${off}` : ", ma non eseguito"}` : "aggiornamento automatico spento, il predefinito per i marketplace di terze parti";
      const detail = `versione in uso ${running}; non verificabile se è l'ultima: il marketplace ${mk} non si aggiorna da ${days} giorni (${new Date(st.lastMs).toISOString().slice(0, 10)}; ${auto})`;
      const fix = `${upd.join(" e poi ")}, ${RESTART}${st.autoUpdate === true ? "" : `; per gli aggiornamenti automatici: /plugin → Marketplaces → ${mk} → attiva l'aggiornamento automatico`}`;
      return { ...out, status: "yellow", detail, fix, commands: upd, stale: { marketplace: mk, days, autoUpdate: st.autoUpdate } };
    }
  }
  return out;
}

// Riga di testa di SessionStart (e systemMessage) per un avviso in evidenza, altrimenti null
export function driftHeader(d, plugin = "jaggaer-virtual-consultant") {
  if (!d?.prominent) return null;
  const color = d.status === "red" ? "rosso" : "giallo";
  return `[${plugin}] ATTENZIONE: PLUGIN NON AGGIORNATO (doctor plugin-version ${color}): ${d.detail}. Comandi: ${d.commands.join(" ; ")} — ${RESTART}.`;
}
