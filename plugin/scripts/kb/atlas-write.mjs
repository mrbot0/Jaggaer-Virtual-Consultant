// kb atlas-write — la memoria dell'esplorazione (soluzione B, richiesta dell'utente del 30/09/2026). L'agente non scrive
// mai in kb/: descrive ciò che ha visto in una bozza (YAML/JSON nella sua cartella di lavoro) e questo script la valida,
// scarta i doppioni dell'Atlas, assegna i codici dal DB e scrive gli item nella conoscenza del CLIENTE
// (customers/<C>/kb/scopes/<S>/…), marcati "osservato in esplorazione" (F1 osservazione-chrome, F12 digerito, F15
// empirica): non validati da una persona.
//
//   atlas-write --in <bozza> --customer <C> --scope <S> [--session <id>] [--workspace <dir>] [--json]
//       bozza: { page: { url, signature?, title? }, obs?: <codice OBS>, items: [ … ] }
//         SEL { type: SEL, label, role, effect?: read|write, testid?, css?, field?, stability?, concept? }
//             effect assente ⇒ dedotto dall'etichetta (salva, invia, conferma… ⇒ write)
//         FLD { type: FLD, label, document, section, field_type, mandatory?: always|never|conditional|undocumented,
//               options?: [valori osservati], technical_name? }
//         FLW { type: FLW, title, document?, trigger?, steps: [passi nel vocabolario dei piani] }
//   atlas-write --from-plan <plan.json> --title "<processo>" --customer <C> --scope <S> [--run <RUN>]
//       il piano di un'esecuzione riuscita (result green in runs/<RUN>/results/) diventa una procedura FLW; i valori dei
//       campi (data) sono redatti e restano come esempio da sostituire alla volta successiva.
//
// Exit code: 0 ok · 1 errore d'uso o bozza non valida · 2 errore di sistema · 3 rifiutato (cliente diverso dalla
// sessione, piano non riuscito).
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname, resolve, basename } from "node:path";
import YAML from "yaml";
import { openDb } from "./db.mjs";
import { isValidCode, SCOPES } from "./codes.mjs";
import { assignSeq, formatCode } from "./assign-seq.mjs";
import { validateItem } from "./validate-schema.mjs";
import { indexItemFile } from "./reindex.mjs";
import { itemFile } from "../lib/kb-items.mjs";
import { atlasIndex, atlasLabelIndex, roleCompatible } from "../chrome/atlas.mjs";
import { normLabel } from "../chrome/snapshot-parse.mjs";
import { readYamlDirCached } from "../lib/yaml-dir-cache.mjs";
import { redactText, secretEnv } from "../chrome/redact.mjs";
import { EFFECT_LABEL } from "../../hooks/lib/guards/config-scope.mjs";
import { confineInputs } from "../lib/text-file.mjs";
import { parseArgs, fail } from "../lib/args.mjs";
import { isMain } from "../lib/is-main.mjs";

// Campo la cui etichetta compare più volte nella stessa pagina (soluzione A): compose-plan non sceglie, chiede.
export const AMBIGUOUS_NOTE = "ambiguo: etichetta ripetuta nella pagina";
export class AtlasWriteError extends Error { constructor(code, m) { super(m); this.code = code; } }
const E1 = (m) => new AtlasWriteError(1, m);
const ROLES = new Set(["button", "link", "menuitem", "tab", "textbox", "combobox", "listbox", "option", "checkbox", "radio", "searchbox", "search_box", "row", "cell", "heading", "img", "switch", "treeitem", "spinbutton", "dialog", "table", "grid"]);
const FIELD_TYPES = new Set(["text", "number", "date", "lookup", "list", "flag", "file", "table"]);
const MANDATORY = new Set(["always", "conditional", "never", "undocumented"]);
const today = () => new Date().toISOString().slice(0, 10);
const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
// 10/12/2026 (punto 9 del piano): le variabili da segreto (secretEnv) si calcolano una volta per scrittura — da atlas-build
// una volta per costruzione — e non a ogni testo redatto (process.env riletto per ogni etichetta, opzione e riga di esempio:
// ~3 s su AVVA ADM). Stessa redazione: redactText considera solo quelle variabili.
const redactor = (env) => (s) => (typeof s === "string" ? redactText(s, { profile: "standard", env }).text : s);

function facets(f4) {
  return { F1: "osservazione-chrome", F4: f4, F5: "saas-core", F6: [], F7: "nessuno", F8: "specifica", F9: "ripetitiva", F10: "R0",
    F11: "deterministico", F12: "digerito", F13: { verified_at: today(), release: "osservata" }, F15: "empirica" };
}
function sourcesOf(draft, red) {
  const s = { kind: "esplorazione", observed_at: today() };
  if (draft.obs) s.obs = String(draft.obs);
  if (draft.page?.url) s.url = red(String(draft.page.url));
  if (draft.run) s.run = String(draft.run);
  return [s];
}

function buildSel(it, draft, red) {
  const label = clip(it.label, 120);
  const role = String(it.role ?? "").toLowerCase();
  if (!label) throw E1("SEL senza label (il nome dell'elemento come appare nello snapshot)");
  if (!ROLES.has(role)) throw E1(`SEL "${label}": role non riconosciuto (${it.role}); usa il ruolo dello snapshot (button, link, textbox, combobox, tab, menuitem…)`);
  const effect = it.effect ?? (EFFECT_LABEL.test(label) ? "write" : "read");
  if (!["read", "write"].includes(effect)) throw E1(`SEL "${label}": effect deve essere read o write`);
  const strategies = [
    ...(it.testid ? [{ kind: "testid", value: String(it.testid) }] : []),
    { kind: "role", value: role, name: label },
    { kind: "text", value: label },
    ...(it.css ? [{ kind: "css", value: String(it.css) }] : []),
  ];
  return (code) => ({
    id: code, type: "SEL", title: clip(`Selettore ${label}`, 140), summary: clip(`${role} "${label}" osservato in esplorazione${draft.page?.title ? ` nella pagina ${draft.page.title}` : ""}.`, 400),
    concept: clip(it.concept ?? label, 120), label, role, effect, strategies, stability: it.stability ?? "medium", ...(it.module ? { module: clip(red(String(it.module)), 120) } : {}),
    ...(draft.page?.signature ? { page: String(draft.page.signature) } : {}), ...(it.field ? { field: String(it.field) } : {}),
    ...(Array.isArray(it.columns) && it.columns.length ? { columns: it.columns.map((c) => clip(red(String(c)), 80)).filter(Boolean).slice(0, 100) } : {}),
    ...(Array.isArray(it.sample_rows) && it.sample_rows.length ? { sample_rows: it.sample_rows.slice(0, 20).map((r) => (Array.isArray(r) ? r : [r]).map((c) => clip(red(String(c)), 80))) } : {}),
    facets: facets("comportamento-ui"), sources: sourcesOf(draft, red),
  });
}

function buildFld(it, draft, red) {
  const label = clip(it.label, 120);
  if (!label) throw E1("FLD senza label");
  const ft = String(it.field_type ?? "text");
  if (!FIELD_TYPES.has(ft)) throw E1(`FLD "${label}": field_type non valido (${ft}): ${[...FIELD_TYPES].join(", ")}`);
  if (it.mandatory && !MANDATORY.has(it.mandatory)) throw E1(`FLD "${label}": mandatory non valido (${it.mandatory})`);
  const document = clip(it.document ?? draft.page?.title ?? "", 80);
  if (!document) throw E1(`FLD "${label}": manca document (il documento JAGGAER: ordine, contratto, richiesta…)`);
  const options = Array.isArray(it.options) ? it.options.map((o) => clip(red(String(o)), 80)).filter(Boolean).slice(0, 100) : [];
  // registro più ricco (05/10/2026): aiuto, segnaposto, sola lettura e valori di esempio (redatti) nelle note del campo;
  // "valori osservati" (le opzioni) resta l'ultimo segmento (enrichField lo aggiorna)
  const samples = Array.isArray(it.samples) ? [...new Set(it.samples.map((v) => clip(red(String(v)), 80)).filter(Boolean))].slice(0, 5) : [];
  const extra = [it.help ? `aiuto: ${clip(red(String(it.help)), 200)}` : null, it.placeholder ? `segnaposto: ${clip(red(String(it.placeholder)), 120)}` : null,
    it.readonly ? "sola lettura" : null, samples.length ? `valori di esempio: ${samples.join(" · ")}` : null].filter(Boolean);
  return (code) => ({
    id: code, type: "FLD", title: clip(`Campo ${label} (${document})`, 140), summary: fldSummary(ft, label, document),
    document, label: { it: label }, section: clip(it.section ?? "principale", 80), field_type: ft, ...(it.module ? { module: clip(red(String(it.module)), 120) } : {}),
    ...(it.technical_name ? { technical_name: String(it.technical_name) } : {}),
    mandatory: { kind: it.mandatory ?? "undocumented" },
    ...((it.ambiguous || options.length || extra.length) ? { notes: [it.ambiguous ? AMBIGUOUS_NOTE : null, ...extra, options.length ? `valori osservati: ${options.join(" · ")}` : null].filter(Boolean).join(" · ") } : {}),
    facets: facets("struttura-dati"), sources: sourcesOf(draft, red),
  });
}

const PLAN_STEP_KEYS = ["n", "verb", "target", "check", "data", "wait_for", "expect", "risk", "action_class", "timeout_ms", "note"];
function redData(d, red) {
  if (typeof d === "string") return red(d);
  if (Array.isArray(d)) return d.map(redData);
  if (d && typeof d === "object") return Object.fromEntries(Object.entries(d).map(([k, v]) => [k, redData(v, red)]));
  return d;
}
function buildFlw(it, draft, red) {
  const title = clip(it.title, 140);
  if (title.length < 3) throw E1("FLW senza title (il nome del processo: crea ordine, crea contratto…)");
  if (!Array.isArray(it.steps) || !it.steps.length) throw E1(`FLW "${title}": nessun passo`);
  const steps = it.steps.map((s, i) => {
    const o = Object.fromEntries(PLAN_STEP_KEYS.filter((k) => s[k] !== undefined).map((k) => [k, k === "data" ? redData(s[k], red) : s[k]]));
    o.n = i + 1;
    return o;
  });
  return (code) => ({
    id: code, type: "FLW", title, summary: clip(it.summary ?? `Procedura "${title}" (${steps.length} passi) ${draft.run ? `memorizzata dall'esecuzione riuscita ${draft.run}` : "osservata in esplorazione"}.`, 400),
    ...(it.document ? { document: String(it.document) } : {}), ...(it.trigger ? { trigger: String(it.trigger) } : {}),
    steps, ...(it.compensation ? { compensation: it.compensation } : {}), ...(it.module ? { module: clip(red(String(it.module)), 120) } : {}),
    facets: facets("procedura"), sources: sourcesOf(draft, red),
  });
}

// Item interi di una cartella dello scope del cliente (fields, flows): gli oggetti dei file, nell'ordine della cartella,
// solo i valori «veri» (un file illeggibile o con YAML rotto non c'è, come prima).
// 11/12/2026 (punto aperto 4, lasciato da perf-3): buildIndex di atlas-build rileggeva e rifaceva il parsing YAML di ogni
// FLD (~820 su AVVA ADM) e FLW (~119) a ogni esecuzione. Ora la cache di scripts/lib/yaml-dir-cache.mjs, la stessa dei SEL
// e di atlasIndex: l'oggetto intero di ogni file (passato per JSON, come la proiezione dei SEL) con mtime e dimensione del
// file. trustMs 0 (predefinito, chi scrive: atlas-build, atlas-write, atlas-warm) ⇒ verifica completa, uno stat per file:
// anche un FLD riscritto sul posto (enrichField) si vede subito. trustMs > 0 (solo per chi legge) ⇒ finestra di fiducia
// su nomi + mtime della cartella, come atlasIndex. Cache illeggibile o non scrivibile ⇒ lettura dal disco, come prima.
const ITEM_KINDS = { fields: "atlas-fld", flows: "atlas-flw" };
const wholeItem = (text) => YAML.parse(text);
export function scopeItemsCached(ws, customer, scope, dir, { trustMs = 0, now = Date.now() } = {}) {
  const kind = ITEM_KINDS[dir];
  if (!kind) throw new Error(`cartella dello scope senza cache: ${dir}`);
  const d = join(ws, "customers", customer, "kb", "scopes", scope, dir);
  return readYamlDirCached(ws, d, kind, wholeItem, { trustMs, now }).map((x) => x.value).filter(Boolean);
}
// I FLD dello scope del cliente: la base del confronto dei doppioni.
export function scopeFields(ws, customer, scope, opts = {}) {
  return scopeItemsCached(ws, customer, scope, "fields", opts);
}

// 18/11/2026 (ciclo di bug fixing): `fields` = l'elenco già letto (indice di atlas-build); senza, la cartella si legge qui.
function existingFld(ws, customer, scope, label, document, module = null, fields = null) {
  const norm = (s) => String(s ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[\s:*]+$/g, "").trim();
  const same = (fields ?? scopeFields(ws, customer, scope)).filter((o) => norm(o?.label?.it) === norm(label) && norm(o?.document) === norm(document));
  // stesso campo = stessa etichetta e documento; con i moduli: prima lo stesso modulo, poi un campo senza modulo
  // (item precedenti); un campo di un altro modulo non è un doppione
  const hit = same.find((o) => (o.module ?? null) === (module ?? null)) ?? same.find((o) => !o.module) ?? (!module ? same.find((o) => o.module) : null);
  return hit?.id ?? null;
}

// Riassunto di un FLD entro le 20 parole di validate-fld (R4) per costruzione (30/10/2026: un'etichetta lunga, ad esempio
// "End Date for Buyer Replies to Messages Visible to Supplier", con un titolo di pagina lungo superava il limite e fermava
// atlas-build). Se il testo pieno non ci sta: l'etichetta si accorcia a 10 parole al più, il documento a quelle che restano
// (4 parole fisse: "Campo", il tipo, "del", "documento"), con … in coda alla parola tagliata (nessuna parola in più).
export const FLD_SUMMARY_WORDS = 20;
const wordsOf = (s) => String(s ?? "").trim().split(/\s+/).filter(Boolean);
const cutWords = (s, n) => { const w = wordsOf(s); return w.length <= n ? w.join(" ") : `${w.slice(0, Math.max(1, n)).join(" ")}…`; };
export function fldSummary(ft, label, document) {
  const full = `Campo ${ft} "${label}" del documento ${document}, osservato in esplorazione.`;
  if (wordsOf(full).length <= FLD_SUMMARY_WORDS) return clip(full, 400);
  const lw = Math.min(wordsOf(label).length, 10);
  const dw = Math.max(1, FLD_SUMMARY_WORDS - 4 - lw);
  return clip(`Campo ${ft} "${cutWords(label, lw)}" del documento ${cutWords(document, dw)}.`, 400);
}

// → { written: [{code, type, label}], skipped: [{type, label, existing}], errors: [{type, label, error}] }
// tolerant (30/10/2026, decisione dell'utente: «quando va in errore non si deve bloccare subito ma deve fare quello che può e
// tracciare l'errore»): un item che non si costruisce o non supera la validazione si scarta con il motivo in `errors`, gli
// altri si scrivono (ognuno nel suo savepoint: un item scartato non consuma il codice). Senza tolerant (bozze scritte a mano
// con atlas-write) il primo errore ferma tutto, come prima.
// index (18/11/2026, ciclo di bug fixing): { atlas, fields } già letti da chi scrive molte bozze di fila (atlas-build, una
// per pagina). Misurato su AVVA (registro reale di 2117 righe, 230 pagine, 9860 SEL e 820 FLD nello scope): ogni bozza
// rileggeva tutto l'Atlas (~47 s per lettura su quel disco) e, per ogni FLD, tutta la cartella dei campi ⇒ ore, e
// atlas-build non finiva mai. Con l'indice si legge una volta sola; gli item scritti si aggiungono all'indice (le bozze
// successive li vedono come doppioni, come prima rileggendo i file).
// db, env (10/12/2026, punto 9 del piano): la connessione al knowledge.db del cliente e le variabili da segreto (secretEnv)
// di chi scrive molte bozze di fila (atlas-build: una connessione e un secretEnv per costruzione, non uno per bozza —
// ~6 s e ~3 s su AVVA ADM). La connessione resta del chiamante (qui non si chiude); ogni bozza ha la sua transazione come
// prima. Senza, writeDraft apre e chiude la sua connessione e calcola secretEnv una volta.
export function writeDraft({ ws, customer, scope, draft, tolerant = false, index = null, db: shared = null, env = null }) {
  if (!/^[A-Z0-9]{4}$/.test(String(customer ?? ""))) throw E1("--customer <C> (4 caratteri) obbligatorio");
  if (!SCOPES.has(scope)) throw E1(`scope non valido: ${scope}`);
  if (!existsSync(join(ws, "customers", customer))) throw E1(`il cliente ${customer} non esiste nel workspace`);
  const items = Array.isArray(draft?.items) ? draft.items : null;
  if (!items || !items.length) throw E1("la bozza non ha items");
  if (items.length > 300) throw E1("al più 300 item per bozza");
  const red = redactor(env ?? secretEnv());
  const atlas = index?.atlas ?? atlasIndex(ws, customer, scope, { trustMs: 0 });   // chi scrive: verifica completa
  const builders = [];
  const skipped = [];
  const errors = [];
  const seen = new Set();
  const fail = (it, err) => { if (!tolerant) throw err; errors.push({ type: String(it?.type ?? "").toUpperCase() || null, label: clip(String(it?.label ?? it?.title ?? ""), 120), error: String(err?.message ?? err).slice(0, 300) }); };
  for (const it of items) try {
    const type = String(it?.type ?? "").toUpperCase();
    if (type === "SEL") {
      const b = buildSel(it, draft, red);
      const probe = { role: String(it.role).toLowerCase(), name: clip(it.label, 120) };
      // stesso esito di atlas.filter((a) => atlasMatch([a], probe)), dall'indice per etichetta (non un passaggio su tutto l'Atlas per SEL)
      const hits = (atlasLabelIndex(atlas).get(normLabel(probe.name)) ?? []).filter((a) => roleCompatible(a.role, probe.role));
      const hit = hits.find((h) => (h.page ?? null) === (draft.page?.signature ?? null)) ?? null;
      const k = `SEL|${probe.role}|${probe.name.toLowerCase()}|${draft.page?.signature ?? ""}`;
      if (hit || seen.has(k)) { skipped.push({ type, label: probe.name, existing: hit?.code ?? "nella bozza" }); continue; }
      seen.add(k); builders.push({ type, label: probe.name, b });
    } else if (type === "FLD") {
      const b = buildFld(it, draft, red);
      const doc = clip(it.document ?? draft.page?.title ?? "", 80);
      const mod = it.module ? clip(red(String(it.module)), 120) : null;   // confronto sul valore che si memorizza
      const ex = existingFld(ws, customer, scope, it.label, doc, mod, index?.fields ?? null);
      const k = `FLD|${clip(it.label, 120).toLowerCase()}|${doc.toLowerCase()}|${mod ?? ""}`;
      if (ex || seen.has(k)) { skipped.push({ type, label: clip(it.label, 120), existing: ex ?? "nella bozza" }); continue; }
      seen.add(k); builders.push({ type, label: clip(it.label, 120), b });
    } else if (type === "FLW") {
      builders.push({ type, label: clip(it.title, 140), b: buildFlw(it, draft, red) });
    } else throw E1(`tipo non ammesso nella bozza: ${it?.type} (SEL, FLD, FLW)`);
  } catch (err) { fail(it, err); }
  const db = shared ?? openDb(join(ws, "customers", customer, "knowledge.db"));
  try {
    const one = ({ type, label, b }) => {
      const key = { level: "C", customer, scope, type };
      const code = formatCode({ ...key, seq: assignSeq(db, key) });
      if (!isValidCode(code)) throw E1(`codice ${code} non valido per il registro`);
      const obj = b(code);
      const v = validateItem(obj);
      if (!v.ok) throw E1(`${type} "${label}" non valido: ${v.errors.slice(0, 4).join("; ")}`);
      const file = itemFile(ws, code, customer);
      if (existsSync(file)) throw E1(`il file ${code} esiste già`);
      const text = YAML.stringify(obj, { lineWidth: 0 });
      indexItemFile(db, join(ws, "customers", customer), file, text);
      return { code, type, label, file, text, obj };
    };
    const written = db.transaction(() => {
      const out = [];
      for (const x of builders) {
        if (!tolerant) { out.push(one(x)); continue; }
        try { out.push(db.transaction(() => one(x))()); } catch (err) { errors.push({ type: x.type, label: x.label, error: String(err?.message ?? err).slice(0, 300) }); }
      }
      return out;
    })();
    for (const w of written) { mkdirSync(dirname(w.file), { recursive: true }); writeFileSync(w.file, w.text); }
    if (index) for (const { type, obj } of written) {
      if (type === "SEL") {
        if (Array.isArray(index.atlas)) index.atlas.push({ code: obj.id, role: obj.role ?? null, label: obj.label ?? null, effect: obj.effect ?? null, field: obj.field ?? null, stability: obj.stability ?? null, page: obj.page ?? null, strategies: obj.strategies ?? [] });
        if (Array.isArray(index.selectors)) index.selectors.push(obj);
      } else if (type === "FLD" && Array.isArray(index.fields)) index.fields.push(obj);
      else if (type === "FLW" && Array.isArray(index.flows)) index.flows.push(obj);
    }
    return { written: written.map(({ code, type, label }) => ({ code, type, label })), skipped, errors };
  } finally { if (!shared) db.close(); }
}

// Un FLD già memorizzato si arricchisce (sessioni successive dell'esplorazione): opzioni unite, obbligo "always" se visto.
// Validato e reindicizzato come un item nuovo; mai altri campi. → true se il file è cambiato
export function enrichField({ ws, customer, scope, code, options = [], mandatory = null, ambiguous = false, db: shared = null, env = null }) {
  // seconda revisione: solo un FLD del cliente attivo e dello scope, nel file che porta il suo codice
  if (!/^[A-Z0-9]{4}$/.test(String(customer)) || !SCOPES.has(scope)) return false;
  if (!new RegExp("^C\\." + customer + "\\." + scope + "\\.FLD\\.(?:\\d{4}|[1-9]\\d{4})$").test(String(code))) return false;
  const file = itemFile(ws, code, customer);
  if (!file || !existsSync(file)) return false;
  const cur = YAML.parse(readFileSync(file, "utf8"));
  if (cur?.id !== code) return false;
  const next = structuredClone(cur);
  let notes = String(cur.notes ?? "");
  // un'ambiguità vista in una sessione successiva si registra: compose-plan chiederà invece di scegliere
  if (ambiguous && !notes.includes(AMBIGUOUS_NOTE)) { notes = [AMBIGUOUS_NOTE, notes || null].filter(Boolean).join(" · "); next.notes = notes; }
  const seen = /valori osservati: (.*)$/.exec(notes)?.[1]?.split(" · ").filter(Boolean) ?? [];
  const red = redactor(env ?? secretEnv());
  const add = options.map((o) => clip(red(String(o)), 80)).filter((o) => o && !seen.includes(o));
  if (add.length) {
    const all = [...seen, ...add].slice(0, 100);
    const head = notes.replace(/(?: · )?valori osservati: .*$/, "");
    next.notes = [head || null, `valori osservati: ${all.join(" · ")}`].filter(Boolean).join(" · ");
  }
  if (mandatory === "always" && next.mandatory?.kind !== "always") next.mandatory = { kind: "always" };
  if (JSON.stringify(next) === JSON.stringify(cur)) return false;
  const v = validateItem(next);
  if (!v.ok) throw E1(`${code} non valido dopo l'arricchimento: ${v.errors.slice(0, 3).join("; ")}`);
  const text = YAML.stringify(next, { lineWidth: 0 });
  const db = shared ?? openDb(join(ws, "customers", customer, "knowledge.db"));
  try { db.transaction(() => { indexItemFile(db, join(ws, "customers", customer), file, text); writeFileSync(file, text); })(); } finally { if (!shared) db.close(); }
  return true;
}

// Piano di un'esecuzione riuscita → bozza con una FLW
export function draftFromPlan({ ws, customer, planFile, title, run = null }) {
  const plan = JSON.parse(readFileSync(planFile, "utf8"));
  if (plan.customer && plan.customer !== customer) throw new AtlasWriteError(3, `il piano è del cliente ${plan.customer}, non di ${customer}`);
  const runId = run ?? basename(dirname(planFile));
  const resFile = join(ws, "customers", customer, "runs", runId, "results", `${plan.plan_id}.yaml`);
  let res = null;
  try { res = YAML.parse(readFileSync(resFile, "utf8")); } catch { /* assente */ }
  if (!res || res.status !== "green") throw new AtlasWriteError(3, `il piano ${plan.plan_id} non ha un esito verde in runs/${runId}/results/: si memorizzano solo esecuzioni riuscite`);
  const comp = (plan.compensations ?? [])[0];
  return { run: runId, items: [{ type: "FLW", title, document: plan.subject ?? undefined, trigger: plan.goal ?? undefined, steps: plan.steps,
    ...(comp ? { compensation: { kind: comp.kind, action: comp.action, entity: comp.entity } } : {}) }] };
}

export const HELP = `uso: kb atlas-write --in <bozza.yaml|json> --customer <C> --scope <S> [--session <id>] [--workspace <dir>] [--json]
     kb atlas-write --from-plan <runs/<RUN>/plan.json> --title "<processo>" --customer <C> --scope <S> [--json]

Scrive nella conoscenza del cliente (customers/<C>/kb/scopes/<S>/selectors|fields|flows) ciò che l'agente ha osservato:
SEL (pulsanti, link, schede, campi come elementi), FLD (campi con tipo, obbligo, valori delle tendine), FLW (procedure).
Doppioni dell'Atlas scartati (stessa etichetta e ruolo compatibile), codici dal DB, schema validato, item marcati
osservazione-chrome / digerito / empirica. --from-plan: solo un piano con esito verde diventa procedura.

Exit code: 0 ok · 1 errore d'uso o bozza non valida · 2 errore di sistema · 3 rifiutato.`;

export async function main(argv, env = process.env) {
  const { opts } = parseArgs(argv);
  const asJson = !!opts.json;
  if (opts.help) { console.log(HELP); return 0; }
  const ws = resolve(opts.workspace || env.JVC_WORKSPACE || env.CLAUDE_PROJECT_DIR || process.cwd());
  try {
    const { resolveSessionId, sessionForIsolation } = await import("../admin/session.mjs");
    let sc = null;
    // perf-2: sessione risolta ma illeggibile ⇒ rifiuto (exit 3), non «nessun cliente» (fail-closed, §46.4)
    try { sc = sessionForIsolation(ws, resolveSessionId({ workspace: ws, arg: opts.session, env })).session?.customer ?? null; } catch (e) { return fail(asJson, 3, e.message); }
    const customer = opts.customer ?? sc;
    if (sc && customer !== sc) return fail(asJson, 3, `--customer ${customer} diverso dal cliente della sessione (${sc})`);
    const scope = String(opts.scope ?? "").toUpperCase();
    const bad = confineInputs(opts, ["in", "from-plan"], { env });
    if (bad) return fail(asJson, 1, bad);
    let draft;
    if (opts["from-plan"]) {
      if (!opts.title) return fail(asJson, 1, "--from-plan richiede --title \"<processo>\"");
      draft = draftFromPlan({ ws, customer, planFile: opts["from-plan"], title: String(opts.title), run: opts.run ?? null });
    } else if (opts.in) {
      const text = readFileSync(opts.in, "utf8");
      try { draft = /\.json$/i.test(opts.in) ? JSON.parse(text) : YAML.parse(text); } catch (e) { return fail(asJson, 1, `bozza illeggibile: ${e.message}`); }
    } else return fail(asJson, 1, "serve --in <bozza> oppure --from-plan <plan.json>");
    const r = writeDraft({ ws, customer, scope, draft });
    console.log(JSON.stringify({ ok: true, customer, scope, written: r.written.length, skipped: r.skipped.length, ...(asJson ? r : { codes: r.written.map((w) => `${w.code} ${w.label}`) }) }));
    return 0;
  } catch (err) {
    if (err instanceof AtlasWriteError) return fail(asJson, err.code, err.message);
    return fail(asJson, 2, `errore di sistema: ${err?.message ?? err}`);
  }
}

if (isMain(import.meta.url)) process.exit(await main(process.argv.slice(2)));
