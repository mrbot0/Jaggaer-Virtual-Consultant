// scripts/kb/atlas-build.mjs — soluzione A (spec 2026-09-30 §A2): dal registro dell'esplorazione della sessione
// (customers/<C>/.sessions/<sid>/atlas/pages.jsonl, scritto solo da observe-append) a FLD, SEL e percorsi (FLW
// "Percorso: <pagina>") nella conoscenza del cliente, tramite writeDraft di atlas-write (validazione, doppioni, codici).
//   kb atlas-build --session <sid> [--scope <S>] [--customer <C>] [--workspace <dir>] [--json]
// Exit: 0 ok · 1 uso o registro assente · 2 sistema · 3 cliente diverso dalla sessione.
import { readFileSync, existsSync, appendFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import YAML from "yaml";
import { writeDraft, enrichField, scopeFields, scopeItemsCached, AtlasWriteError } from "./atlas-write.mjs";
import { openDb } from "./db.mjs";
import { secretEnv } from "../chrome/redact.mjs";
import { atlasIndex } from "../chrome/atlas.mjs";
import { SCOPES } from "./codes.mjs";
import { isSafeSessionId } from "../../hooks/lib/workspace.mjs";
import { EFFECT_LABEL } from "../../hooks/lib/guards/config-scope.mjs";
import { normLabel } from "../chrome/snapshot-parse.mjs";
import { parseArgs, fail } from "../lib/args.mjs";
import { isMain } from "../lib/is-main.mjs";
import { readYamlDirCached } from "../lib/yaml-dir-cache.mjs";

const SEL_ROLES = new Set(["button", "link", "menuitem", "tab", "checkbox", "radio", "combobox", "textbox", "searchbox", "spinbutton", "switch", "textarea"]);
const FIELD_TYPE = { textbox: "text", textarea: "text", spinbutton: "number", combobox: "list", listbox: "list", checkbox: "flag", switch: "flag", searchbox: "lookup" };
const SECTION_ROLES = new Set(["group", "region", "form", "tabpanel"]);
const DRAFT_MAX = 300;   // il limite di writeDraft per bozza
const sigPath = (sig) => String(sig ?? "").split("#")[0];

export function readLog(file) {
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

const INPUT_ROLES = new Set(["textbox", "searchbox", "spinbutton", "combobox", "textarea", "listbox"]);
const groupOf = (role) => (INPUT_ROLES.has(role) ? "input" : role);
// valori di una tendina: solo se aperta (≥ 2 opzioni) e mai per elenchi di persone (dati, non struttura)
const PERSON_LABEL = /\b(richiedente|utente|user|buyer|acquirente|approvatore|approver|requester|owner|proprietario|assegnatario|assignee|referente|contatto|contact|responsabile|creato da|created by|nominativo|nome e cognome|dipendente|employee|richiesto da|approvato da|delegato|delegate|manager|persona|person)\b/i;
const CREATE_DOC = /\b(crea|creare|creazione|nuov[oaie]|new|create)\b/i;
const SAVE_LABEL = /\b(salva|save)\b/i;
const SEND_LABEL = /\b(invia|inoltra|trasmetti|submit|send|conferma|confirm|approva|approve|pubblica|publish|place order)\b/i;
const MASK = /\[[a-z][a-z.-]*\]/i;
const BREADCRUMB = /\b(breadcrumbs?|briciole|percorso|sei qui|you are here)\b/i;
const MODULE_SEP = " › ";
const ROOT_CRUMB = /^(home|pagina iniziale|inizio|start|dashboard)$/i;
const clipModule = (m) => (m ? String(m).replace(/\s+/g, " ").trim().slice(0, 120) : null);
const moduleKey = (m) => m ?? "";

// Modulo di una pagina (richiesta dell'utente, 30/09/2026): dalle briciole di pane dell'ultima visita (al più due livelli,
// senza la pagina stessa), altrimenti dal percorso di menu: i click verso pagine che non sono moduli di creazione, al più due.
function breadcrumbModule(els, document) {
  const nav = els.find((e) => e.role === "navigation" && BREADCRUMB.test(String(e.name ?? "")));
  if (!nav) return null;
  const inside = (e) => { let q = e.parent; for (let hop = 0; q != null && hop < 200; hop++) { if (q === nav.i) return true; q = els[q]?.parent; } return false; };
  // revisione del modulo: niente radice (Home…), niente livelli con numeri o dati oscurati (record, persone), mai la pagina
  const names = els.filter((e) => e.role === "link" && e.name && inside(e)).map((e) => e.name)
    .filter((n) => normLabel(n) !== normLabel(document) && !ROOT_CRUMB.test(String(n).trim()) && !/\d/.test(n) && !MASK.test(n));
  return names.length ? names.slice(0, 2).join(MODULE_SEP) : null;
}

// Revisione finale (I3, I6, I7): tutte le visite di una pagina si uniscono (opzioni e obbligo visti in una visita
// qualsiasi); un'etichetta ripetuta nella stessa visita con lo stesso gruppo di ruolo è ambigua (nessun SEL, FLD marcato:
// compose-plan chiede invece di scegliere); un click su un'etichetta con effetto non diventa un arco di percorso.
// tipo di un campo di testo dagli indizi della pagina (05/10/2026): data o numero da nome, aiuto, segnaposto o valore
const DATE_HINT = /(gg\/mm|dd\/mm|mm\/dd|\bdata\b|\bdate\b)/i;
const DATE_VALUE = /^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$|^\d{4}-\d{2}-\d{2}$/;
const NUMBER_HINT = /(quantit|importo|prezzo|amount|qty|quantity|price|valore|totale|total)/i;
function fieldTypeOf(e) {
  const base = FIELD_TYPE[e.role];
  if (base !== "text" || e.multiline) return base;
  const hints = `${e.name ?? ""} ${e.help ?? ""} ${e.placeholder ?? ""}`;
  if (DATE_HINT.test(hints) || DATE_VALUE.test(String(e.sample ?? ""))) return "date";
  // il numero solo dagli indizi: un valore numerico da solo (codici, CAP, numeri d'ordine) non fa di un campo un numero
  if (NUMBER_HINT.test(hints)) return "number";
  return base;
}

// Esplorazione libera (26/10/2026): un record parziale (un pezzo di una pagina pesante) si unisce alla visita precedente
// della stessa page_sig. Unione senza doppioni: un elemento del pezzo è lo stesso di uno della visita se ha ruolo, nome
// (normalizzato) e marca di record uguali e lo stesso genitore (già unito); la radice del pezzo (senza genitore) si
// riconosce dal solo ruolo+nome. Ogni elemento della visita vale per al più un elemento del pezzo (due "Salva" distinti
// nello stesso pezzo restano due). Un elemento ritrovato prende le informazioni che il pezzo aggiunge (obbligo, aiuto…).
// Correzione 4 dopo la revisione (27/10/2026): quando i due elementi hanno il ref (record scritti da observe-append), lo
// stesso elemento è lo stesso ref con lo stesso ruolo e nome; ref diversi ⇒ elementi diversi (due pulsanti omonimi in
// pezzi diversi, o figli di contenitori non registrati, restano distinti). Il confronto per ruolo+nome resta per i record
// senza ref (registri precedenti).
const ENRICH = ["required", "disabled", "checked", "level", "help", "placeholder", "readonly", "invalid", "multiline", "href", "sample"];
const ownKey = (e) => `${e.role}|${normLabel(e.name ?? "")}|${e.record ? 1 : 0}`;
export function mergeVisit(base, add) {
  const out = base.map((e) => ({ ...e }));
  const byKey = new Map();
  out.forEach((e, i) => { const k = ownKey(e); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(i); });
  const used = new Set();
  const map = new Map();   // indice dell'elemento nel pezzo → indice nella visita
  add.forEach((e, j) => {
    const idx = e.i ?? j;
    const par = e.parent != null && map.has(e.parent) ? map.get(e.parent) : null;
    const hit = (byKey.get(ownKey(e)) ?? []).find((i) => !used.has(i) && (e.ref != null && out[i].ref != null ? out[i].ref === e.ref
      : e.parent == null || (out[i].parent ?? null) === par));
    if (hit !== undefined) {
      used.add(hit);
      map.set(idx, hit);
      for (const f of ENRICH) if (e[f] !== undefined && out[hit][f] === undefined) out[hit][f] = e[f];
      return;
    }
    const { i: _i, parent: _p, ...rest } = e;
    map.set(idx, out.length);
    out.push({ i: out.length, parent: par, ...rest });
  });
  return out;
}

export function buildDrafts(lines, { knownModules = new Map() } = {}) {
  const pages = new Map();
  const edges = [];
  const effects = [];
  let pendingClick = null;
  let lastSig = null;
  // revisione 05/10/2026 (I5): ogni azione con effetto entra subito nell'elenco; la pagina successiva ne completa il
  // risultato (anche di più azioni di fila); quelle in coda restano con risultato null
  let openEffects = [];
  for (const l of lines) {
    if (l.kind === "click") {
      if (l.effect) { const e = { from: l.from_sig ?? null, to: null, action: l.target?.name ?? "", ts: l.ts ?? null, ...(l.uncertain ? { uncertain: true } : {}) }; effects.push(e); openEffects.push(e); }
      // un click su un record (riga, cella) non diventa mai un arco di percorso: è un dato, non la navigazione (e chiude
      // l'arco di un click precedente)
      pendingClick = l.record ? null : l;
      continue;
    }
    if (l.kind !== "page" || !l.page_sig) continue;
    const name = pendingClick?.target?.name ?? "";
    if (pendingClick?.from_sig && pendingClick.from_sig !== l.page_sig && name && !EFFECT_LABEL.test(name)) edges.push({ from: pendingClick.from_sig, to: l.page_sig, name });
    for (const e of openEffects) e.to = l.page_sig;
    pendingClick = null;
    openEffects = [];
    // un pezzo (record parziale) della stessa pagina della riga di pagina precedente si unisce a quella visita; N5 (verifica
    // del 27/10/2026): mai un pezzo marcato after_action (letto dopo un'azione: è una visita nuova)
    const merge = l.partial === true && l.after_action !== true && lastSig === l.page_sig && pages.has(l.page_sig);
    lastSig = l.page_sig;
    const els = merge ? mergeVisit(pages.get(l.page_sig).visits.at(-1) ?? [], l.elements ?? []) : l.elements ?? [];
    // nome della pagina = titolo principale (h1), come il document dei suoi FLD: il percorso "Percorso: <nome>" e i campi
    // devono coincidere perché compose-plan li trovi insieme (il titolo della scheda ha spesso il nome del tenant)
    const document = els.find((e) => e.role === "heading" && e.level === 1 && e.name)?.name ?? l.title ?? l.page_sig;
    const p = pages.get(l.page_sig) ?? { title: l.title, document, url_path: l.url_path, visits: [], unlabeled: 0, iframes: 0, masked: false };
    if (merge) p.visits[p.visits.length - 1] = els; else p.visits.push(els);
    // seconda revisione: lo stato "da fare" viene dall'ULTIMA visita (così l'elenco si svuota quando l'agente rimedia)
    p.unlabeled = els.filter((e) => FIELD_TYPE[e.role] && !e.name).length;
    p.iframes = merge ? Math.max(p.iframes, Number(l.iframes) || 0) : Number(l.iframes) || 0;
    p.masked = els.some((e) => MASK.test(String(e.name ?? "")));
    pages.set(l.page_sig, p);
  }
  // percorsi (BFS dall'ingresso) prima dei campi: servono anche per il modulo di ogni pagina
  const entry = lines.find((l) => l.kind === "page" && l.page_sig)?.page_sig ?? null;
  const prev = new Map(entry ? [[entry, null]] : []);
  if (entry) {
    const queue = [entry];
    while (queue.length) {
      const cur = queue.shift();
      for (const e of edges.filter((x) => x.from === cur)) if (!prev.has(e.to)) { prev.set(e.to, e); queue.push(e.to); }
    }
  }
  const chainOf = (sig) => { const chain = []; for (let x = prev.get(sig); x; x = prev.get(x.from)) chain.unshift(x); return chain; };
  for (const [sig, p] of pages) {
    const last = p.visits.at(-1) ?? [];
    const menu = chainOf(sig).filter((c) => !CREATE_DOC.test(pages.get(c.to)?.document ?? "")).map((c) => c.name).slice(0, 2);
    // il modulo è della PAGINA, non della strada fatta: quello già memorizzato per questa firma vince (revisione del modulo)
    p.module = clipModule(knownModules.get(sig) ?? breadcrumbModule(last, p.document) ?? (menu.length ? menu.join(MODULE_SEP) : null));
  }
  const fields = [];
  const sels = [];
  for (const [sig, p] of pages) {
    const fmap = new Map();
    const smap = new Map();
    const ambiguous = new Set();
    for (const els of p.visits) {
      const sectionOf = (e) => {
        let q = e.parent;
        for (let hop = 0; q != null && hop < 200; hop++) { const a = els[q]; if (!a) break; if (SECTION_ROLES.has(a.role) && a.name) return a.name; q = a.parent; }
        return "principale";
      };
      const count = new Map();
      for (const e of els) {
        if (e.record || !e.name || (!SEL_ROLES.has(e.role) && !FIELD_TYPE[e.role])) continue;
        const k = `${groupOf(e.role)}|${normLabel(e.name)}`;
        count.set(k, (count.get(k) ?? 0) + 1);
      }
      for (const [k, n] of count) if (n > 1) ambiguous.add(k);
      for (const e of els) {
        if (!e.name || e.record) continue;
        const k = `${groupOf(e.role)}|${normLabel(e.name)}`;
        if (FIELD_TYPE[e.role]) {
          const f = fmap.get(k) ?? { type: "FLD", page_sig: sig, label: e.name, document: p.document, section: sectionOf(e), field_type: fieldTypeOf(e), mandatory: "undocumented", options: [], samples: [], ...(p.module ? { module: p.module } : {}) };
          if (e.required) f.mandatory = "always";
          if (e.sample && !f.samples.includes(e.sample) && f.samples.length < 5) f.samples.push(e.sample);
          if (e.help && !f.help) f.help = e.help;
          if (e.placeholder && !f.placeholder) f.placeholder = e.placeholder;
          if (e.readonly) f.readonly = true;
          if (f.field_type === "text" && fieldTypeOf(e) !== "text") f.field_type = fieldTypeOf(e);
          for (const o of els.filter((x) => x.parent === e.i && x.role === "option" && x.name)) if (!f.options.includes(o.name)) f.options.push(o.name);
          fmap.set(k, f);
        }
        if (SEL_ROLES.has(e.role) && !smap.has(k)) smap.set(k, { type: "SEL", page_sig: sig, label: e.name, role: e.role, ...(p.module ? { module: p.module } : {}), ...(FIELD_TYPE[e.role] ? { fieldLabel: e.name, document: p.document } : {}) });
      }
    }
    for (const [k, f] of fmap) {
      // elenchi di persone: né opzioni né valori di esempio (nomi di persone)
      if (PERSON_LABEL.test(f.label)) { f.person_list = true; delete f.options; delete f.samples; } else if (f.options.length < 2) delete f.options;
      if (f.samples && !f.samples.length) delete f.samples;
      if (ambiguous.has(k)) f.ambiguous = true;
      fields.push(f);
    }
    for (const [k, sel] of smap) if (!ambiguous.has(k)) sels.push(sel);
    // tabelle (05/10/2026): un SEL per tabella con nome, con le colonne e fino a 5 righe di esempio dell'ultima visita
    const last = p.visits.at(-1) ?? [];
    const under = (e, t) => { let q = e.parent; for (let hop = 0; q != null && hop < 200; hop++) { if (q === t.i) return true; q = last[q]?.parent; } return false; };
    for (const t of last.filter((e) => (e.role === "table" || e.role === "grid") && e.name)) {
      const columns = last.filter((e) => e.role === "columnheader" && e.name && under(e, t)).map((e) => e.name);
      const sample_rows = last.filter((e) => e.role === "row" && under(e, t))
        .map((r) => last.filter((c) => (c.role === "cell" || c.role === "gridcell") && c.name && c.parent === r.i).map((c) => c.name))
        .filter((r) => r.length).slice(0, 5);
      sels.push({ type: "SEL", page_sig: sig, label: t.name, role: t.role, ...(p.module ? { module: p.module } : {}), ...(columns.length ? { columns } : {}), ...(sample_rows.length ? { sample_rows } : {}) });
    }
  }
  const routes = [];
  if (entry) {
    for (const [sig, e] of prev) {
      if (!e) continue;
      const chain = chainOf(sig);
      routes.push({ page_sig: sig, title: pages.get(sig)?.document ?? sig, module: pages.get(sig)?.module ?? null, steps: [{ kind: "navigate", url_path: pages.get(entry)?.url_path ?? "/", sig: entry },
        ...chain.map((c) => ({ kind: "click", name: c.name, role: (pages.get(c.from)?.visits ?? []).flat().find((el) => normLabel(el.name) === normLabel(c.name))?.role ?? "link", from_sig: c.from, to_sig: c.to }))] });
    }
  }
  const doc = (s) => pages.get(s)?.document ?? s;
  return { pages, fields, sels, routes, effects: effects.map((e) => ({ page: e.from ? doc(e.from) : null, action: e.action, result: e.to ? doc(e.to) : null, result_sig: e.to, module: pages.get(e.from)?.module ?? null, ts: e.ts, ...(e.uncertain ? { uncertain: true } : {}) })) };
}

// Voce dell'Atlas (forma di atlasIndex) da un SEL già letto: stessi campi e stessi ripieghi sulle strategie.
const SEL_CODE = /^[SCL]\.[A-Z0-9]{3,4}\.[A-Z0-9]{3}\.SEL\.(?:\d{4}|[1-9]\d{4})(\.v\d+)?$/;
const str = (v) => (v === null || v === undefined ? null : String(v));
function atlasEntry(code, o) {
  const s = Array.isArray(o.strategies) ? o.strategies : [];
  const label = str(o.label) ?? str(s.find((x) => x?.name)?.name) ?? str(s.find((x) => x?.kind === "label")?.value) ?? str(s.find((x) => x?.kind === "text")?.value);
  const role = str(o.role) ?? str(s.find((x) => x?.kind === "role")?.value);
  return { code, role, label, effect: str(o.effect), field: str(o.field), stability: str(o.stability), page: str(o.page), strategies: s };
}

// 18/11/2026 (ciclo di bug fixing): l'indice dello scope letto UNA volta per tutta la costruzione (prima ogni pagina
// rileggeva l'Atlas e ogni FLD la cartella dei campi: su AVVA, 230 pagine × 9860 SEL, ore). I SEL del cliente si leggono
// una volta (oggetti per moduli e percorsi, voci dell'Atlas per i doppioni); quelli del prodotto con atlasIndex.
// Ciclo 2 di bug fixing (10/12/2026, copia di AVVA ADM: ~70 min, ~91% nel leggere e nel parsing YAML dei 9860 SEL a ogni
// esecuzione): dei SEL del cliente si conservano in cache (scripts/lib/yaml-dir-cache.mjs, convalida su mtime e dimensione
// di ogni file) solo i campi che la costruzione usa — Atlas (atlasEntry), moduli per pagina, percorsi per etichetta. Gli
// oggetti di `selectors` sono quindi questa proiezione (i SEL scritti nella costruzione vi si aggiungono interi).
const SEL_FIELDS = ["id", "page", "module", "label", "role", "effect", "field", "stability"];
function selProjection(text) {
  const o = YAML.parse(text);
  if (!o || typeof o !== "object") return null;
  const p = {};
  for (const k of SEL_FIELDS) if (o[k] !== undefined) p[k] = o[k];
  if (o.strategies !== undefined) p.strategies = o.strategies;
  return p;
}
// 11/12/2026 (punto aperto 4): anche i FLD e le FLW dello scope dalla stessa cache (scopeItemsCached di atlas-write: oggetti
// interi, stesso esito della lettura di prima). trustMs: 0 predefinito, perché chi chiama buildIndex scrive (atlas-build) o
// riscalda la cache (atlas-warm): verifica completa di ogni cartella (SEL del prodotto e del cliente, FLD, FLW). Un lettore
// può passare { trustMs } (finestra di fiducia di atlasIndex: nomi + mtime della cartella).
export function buildIndex(ws, customer, scope, { trustMs = 0, now = Date.now() } = {}) {
  const selectors = [];
  const atlas = atlasIndex(ws, null, scope, { trustMs, now });
  const d = join(ws, "customers", customer, "kb", "scopes", scope, "selectors");
  for (const { file, value: o } of readYamlDirCached(ws, d, "atlas-sel", selProjection, { trustMs, now })) {
    if (!o || typeof o !== "object") continue;
    const code = file.slice(0, -5);
    selectors.push(o);
    if (SEL_CODE.test(code) && o.id === code) atlas.push(atlasEntry(code, o));
  }
  return { atlas, selectors, fields: scopeFields(ws, customer, scope, { trustMs, now }), flows: scopeItemsCached(ws, customer, scope, "flows", { trustMs, now }) };
}

export function atlasBuild({ ws, customer, scope, sid }) {
  // revisione finale (C1): mai un percorso costruito da valori non validati (sessione, cliente, scope)
  if (!isSafeSessionId(String(sid ?? ""))) throw new AtlasWriteError(1, `sessione non valida: ${sid}`);
  if (!/^[A-Z0-9]{4}$/.test(String(customer ?? ""))) throw new AtlasWriteError(1, `cliente non valido: ${customer}`);
  if (!SCOPES.has(scope)) throw new AtlasWriteError(1, `scope non valido: ${scope}`);
  const file = join(ws, "customers", customer, ".sessions", sid, "atlas", "pages.jsonl");
  if (!existsSync(file)) throw new AtlasWriteError(1, `nessun registro dell'esplorazione per la sessione ${sid}`);
  const index = buildIndex(ws, customer, scope);
  // moduli già memorizzati per pagina (dai SEL esistenti): una pagina raggiunta per un'altra strada non cambia modulo
  const knownModules = new Map(index.selectors.filter((s) => s.page && s.module).map((s) => [s.page, s.module]));
  const d = buildDrafts(readLog(file), { knownModules });
  // 10/12/2026 (punto 9 del piano): una connessione al DB e un secretEnv per tutta la costruzione, condivisi da ogni bozza e
  // arricchimento (prima uno per bozza: apertura, pragma e controllo dello schema ~460 volte, process.env riletto a ogni
  // testo redatto). Ogni bozza resta nella sua transazione; la connessione si chiude alla fine, anche dopo un errore.
  // Se il DB non si apre, ogni bozza riprova da sé e l'errore si traccia pagina per pagina come prima (mai un blocco qui).
  let db = null;
  try { db = openDb(join(ws, "customers", customer, "knowledge.db")); } catch { /* tracciato dalle bozze */ }
  try { return buildWith({ ws, customer, scope, file, index, d, db, env: secretEnv() }); } finally { db?.close(); }
}

function buildWith({ ws, customer, scope, file, index, d, db, env }) {
  const written = [];
  const skipped = [];
  // 30/10/2026 (decisione dell'utente: «quando va in errore non si deve bloccare subito ma deve fare quello che può e
  // tracciare l'errore»): ogni pagina e ogni item in modalità tollerante; un errore si registra in `errors` (e nel file
  // atlas/build-errors.jsonl della sessione) e il resto prosegue
  const errors = [];
  const add = (r, page = null) => { written.push(...r.written); skipped.push(...r.skipped); errors.push(...(r.errors ?? []).map((e) => ({ page, ...e }))); };
  const guard = (page, what, fn) => { try { return fn(); } catch (err) { errors.push({ page, type: what, label: null, error: String(err?.message ?? err).slice(0, 300) }); return null; } };
  const updated = [];
  // 18/11/2026 (ciclo di bug fixing): una pagina con più di 300 elementi (su AVVA «formsearch», 300+ SEL) era rifiutata per
  // intero da writeDraft («al più 300 item per bozza») a ogni esecuzione e non si memorizzava mai: si scrive a lotti da 300
  // (i doppioni fra un lotto e l'altro li vede l'indice, aggiornato a ogni lotto). Un lotto che fallisce non ferma gli altri.
  const pageDraft = (sig, what, items) => {
    const out = { written: [], skipped: [], errors: [] };
    let any = false;
    for (let i = 0; i < items.length; i += DRAFT_MAX) {
      const r = guard(sig, what, () => writeDraft({ ws, customer, scope, draft: { page: { signature: sig, title: d.pages.get(sig)?.title }, items: items.slice(i, i + DRAFT_MAX) }, tolerant: true, index, db, env }));
      if (!r) continue;
      any = true;
      out.written.push(...r.written); out.skipped.push(...r.skipped); out.errors.push(...(r.errors ?? []));
    }
    return any ? out : null;
  };
  for (const sig of new Set(d.fields.map((f) => f.page_sig))) {
    const items = d.fields.filter((f) => f.page_sig === sig).map(({ page_sig, person_list, ...f }) => f);
    const r = pageDraft(sig, "FLD", items);
    if (!r) continue;
    add(r, sig);
    // un campo già memorizzato (sessione precedente) si arricchisce con ciò che questa sessione ha visto in più
    for (const sk of r.skipped.filter((x) => x.type === "FLD" && /\.FLD\.(?:\d{4}|[1-9]\d{4})/.test(String(x.existing)))) {
      const it = items.find((i) => i.label === sk.label);
      if (it && guard(sig, "FLD-arricchimento", () => enrichField({ ws, customer, scope, code: sk.existing, options: it.options ?? [], mandatory: it.mandatory, ambiguous: !!it.ambiguous, db, env }))) updated.push(sk.existing);
    }
  }
  // campi per etichetta e documento normalizzati, nell'ordine dell'elenco (stesso esito del filtro su tutti i campi per ogni SEL)
  const fldByKey = new Map();
  for (const f of index.fields) { const k = `${normLabel(f.label?.it)}|${normLabel(f.document)}`; if (!fldByKey.has(k)) fldByKey.set(k, []); fldByKey.get(k).push(f); }
  // stesso campo = stessa etichetta, stesso documento e stesso modulo (un campo senza modulo vale per ogni modulo)
  const fldCode = (label, document, module) => {
    const same = fldByKey.get(`${normLabel(label)}|${normLabel(document)}`) ?? [];
    // prima lo stesso modulo, poi un campo senza modulo (item precedenti), mai il campo di un altro modulo
    return (same.find((f) => (f.module ?? null) === (module ?? null)) ?? same.find((f) => !f.module) ?? (!module ? same[0] : null))?.id;
  };
  for (const sig of new Set(d.sels.map((s) => s.page_sig))) {
    const items = d.sels.filter((s) => s.page_sig === sig).map(({ page_sig, fieldLabel, document, ...s }) => {
      const code = fieldLabel ? fldCode(fieldLabel, document, s.module) : null;
      return code ? { ...s, field: code } : s;
    });
    const r = pageDraft(sig, "SEL", items);
    if (r) add(r, sig);
  }
  const selByLabel = new Map();
  for (const s of index.selectors) { const k = normLabel(s.label); if (!selByLabel.has(k)) selByLabel.set(k, []); selByLabel.get(k).push(s); }
  const selCode = (name, sig) => (selByLabel.get(normLabel(name)) ?? []).find((s) => !s.page || s.page === sig)?.id;
  const haveTitles = new Set(index.flows.map((f) => `${f.title}|${moduleKey(f.module)}`));
  const flws = [];
  for (const r of d.routes) {
    const title = `Percorso: ${r.title}`.slice(0, 140);
    if (haveTitles.has(`${title}|${moduleKey(r.module)}`)) { skipped.push({ type: "FLW", label: title, existing: "stesso titolo e modulo" }); continue; }
    const steps = [];
    let ok = true;
    for (const s of r.steps) {
      if (s.kind === "navigate") steps.push({ verb: "NAVIGATE", action_class: "ACT-OBS", target: { url_pattern: s.url_path }, expect: { page_sig: sigPath(s.sig) } });
      else {
        const code = selCode(s.name, s.from_sig);
        if (!code) { ok = false; break; }
        steps.push({ verb: "CLICK", action_class: "ACT-OBS", target: code, expect: { page_sig: sigPath(s.to_sig) } });
      }
    }
    if (ok) flws.push({ type: "FLW", title, trigger: "navigazione", steps, ...(r.module ? { module: r.module } : {}) });
    else skipped.push({ type: "FLW", label: title, existing: "passo senza selettore" });
  }
  for (let i = 0; i < flws.length; i += DRAFT_MAX) { const r = guard(null, "FLW", () => writeDraft({ ws, customer, scope, draft: { items: flws.slice(i, i + DRAFT_MAX) }, tolerant: true, index, db, env })); if (r) add(r); }
  const todo = atlasTodo(d);
  if (errors.length) {
    try { appendFileSync(join(dirname(file), "build-errors.jsonl"), `${errors.map((e) => JSON.stringify({ ts: new Date().toISOString(), ...e })).join("\n")}\n`); } catch { /* la traccia resta nell'uscita */ }
  }
  return { pages: d.pages.size, written, skipped, updated, errors, todo, modules: moduleSummary(d, todo), effects: d.effects };
}

// Verifica automatica della mappa (taratura sulle pagine vere): ciò che la mappa non sa ancora, come azioni che l'agente
// esegue da solo durante l'esplorazione (poi rilancia atlas-build finché l'elenco è vuoto o il budget finisce).
export function atlasTodo(d) {
  const todo = [];
  const entry = [...d.pages.keys()][0];
  const routed = new Set(d.routes.map((r) => r.page_sig));
  for (const [sig, p] of d.pages) {
    const page = p.document;
    const add = (t) => todo.push({ ...t, module: p.module ?? null });
    const fields = d.fields.filter((f) => f.page_sig === sig);
    for (const f of fields) {
      if (f.field_type === "list" && !f.options && !f.person_list) add({ kind: "open-dropdown", auto: true, page, what: f.label, action: `apri la tendina «${f.label}» nella pagina «${page}» e rifai take_snapshot a tendina aperta` });
      if (f.ambiguous) add({ kind: "ambiguous", auto: false, page, what: f.label, action: `l'etichetta «${f.label}» compare più volte in «${page}»: completa con atlas-write un SEL distinto (testid o css) per ciascuno, con la sezione` });
    }
    if (p.unlabeled) add({ kind: "unlabeled", auto: false, page, what: String(p.unlabeled), action: `${p.unlabeled} campi senza etichetta in «${page}»: identificali (tooltip, etichetta vicina, segnaposto) e completali con atlas-write` });
    if (sig !== entry && !routed.has(sig)) add({ kind: "no-route", auto: true, page, action: `raggiungi «${page}» cliccando dal menu (non aprendo l'indirizzo), così il percorso si memorizza` });
    if (p.iframes) add({ kind: "iframe", auto: false, page, what: String(p.iframes), action: `«${page}» contiene ${p.iframes} iframe non letti: apri il contenuto del frame solo se il suo host è fra quelli dichiarati (navigate all'indirizzo del frame, poi take_snapshot); altrimenti segnalalo` });
    if (fields.length && CREATE_DOC.test(page) && !d.sels.some((s) => s.page_sig === sig && SAVE_LABEL.test(s.label) && !SEND_LABEL.test(s.label))) {
      add({ kind: "no-save", auto: true, page, action: `pulsante di solo salvataggio non visto in «${page}»: scorri o espandi la pagina (sezioni chiuse, barra in fondo) e rifai take_snapshot` });
    }
    if (p.masked) add({ kind: "redacted", auto: false, page, action: `in «${page}» alcune etichette contenevano dati personali (oscurati): non usarle come riferimento e segnalalo nel rapporto` });
  }
  return todo;
}

// Copertura per modulo: pagine, campi, selettori e voci "da fare" di ogni modulo ("(senza modulo)" per l'ingresso e le
// pagine non ancora collocate)
export function moduleSummary(d, todo) {
  const out = {};
  const bucket = (m) => (out[m ?? "(senza modulo)"] ??= { pages: 0, fields: 0, selectors: 0, todo: 0 });
  for (const [sig, p] of d.pages) {
    const b = bucket(p.module);
    b.pages++;
    b.fields += d.fields.filter((f) => f.page_sig === sig).length;
    b.selectors += d.sels.filter((x) => x.page_sig === sig).length;
  }
  for (const t of todo) bucket(t.module).todo++;
  return out;
}

export const HELP = `uso: kb atlas-build --session <sid> [--scope <S>] [--customer <C>] [--workspace <dir>] [--json]

Dal registro dell'esplorazione della sessione (scritto da observe-append) alla mappa nella conoscenza del cliente:
FLD (tipo, obbligo, sezione, valori delle tendine), SEL (legati ai campi, effetto dall'etichetta) e percorsi di
navigazione "Percorso: <pagina>" (FLW). Doppioni scartati; seconda esecuzione sulla stessa sessione senza item nuovi;
campi già memorizzati arricchiti (valori, obbligo). Restituisce l'elenco "todo" di ciò che la mappa non sa ancora
(tendine da aprire, campi senza etichetta, etichette ripetute, pagine senza percorso, iframe, salvataggio non visto).

Sessione riusata da un cliente all'altro: --customer <C> diverso dal cliente attuale è ammesso se la sessione ha un
registro dell'esplorazione di <C> (customers/<C>/.sessions/<sid>/atlas/pages.jsonl); scope dal session.json di <C>.

Exit code: 0 ok · 1 uso o registro assente · 2 sistema · 3 cliente diverso dalla sessione senza un suo registro, o sessione illeggibile.`;

export async function main(argv, env = process.env) {
  const { opts } = parseArgs(argv);
  const asJson = !!opts.json;
  if (opts.help) { console.log(HELP); return 0; }
  const ws = resolve(opts.workspace || env.JVC_WORKSPACE || env.CLAUDE_PROJECT_DIR || process.cwd());
  try {
    const { resolveSessionId, sessionForIsolation } = await import("../admin/session.mjs");
    if (opts.session != null && !isSafeSessionId(String(opts.session))) return fail(asJson, 1, `--session non valida: ${opts.session}`);
    let sid = opts.session ?? null;
    try { sid ??= resolveSessionId({ workspace: ws, arg: null, env }); } catch { /* nessuna sessione attiva */ }
    if (!sid) return fail(asJson, 1, "--session <sid> obbligatorio (nessuna sessione attiva)");
    let session = null;
    // perf-2: sessione illeggibile ⇒ rifiuto (exit 3), non «nessun cliente» (fail-closed, §46.4)
    try { session = sessionForIsolation(ws, sid).session ?? null; } catch (e) { return fail(asJson, 3, e.message); }
    const customer = opts.customer ?? session?.customer;
    if (!customer) return fail(asJson, 1, "nessun cliente: --customer <C> o una sessione attiva");
    // ciclo 2 di bug fixing (10/12/2026, sessione reale dd99617c riusata da AVVA a ENEL): il puntatore indica il cliente
    // attuale; un altro cliente è ammesso solo se la sessione ha lavorato anche per lui — il suo registro dell'esplorazione e il
    // suo session.json stanno nella SUA cartella di sessione. Si legge e si scrive solo quel cliente; lo scope viene dal suo
    // session.json. Senza registro di quel cliente resta 3.
    let note = null;
    let own = session;
    if (session?.customer && customer !== session.customer) {
      const cdir = /^[A-Z0-9]{4}$/.test(String(customer)) ? join(ws, "customers", customer, ".sessions", String(sid)) : null;
      if (!cdir || !existsSync(join(cdir, "atlas", "pages.jsonl"))) return fail(asJson, 3, `--customer ${customer} diverso dal cliente della sessione (${session.customer}) e nessun registro dell'esplorazione di ${customer} in questa sessione`);
      try { own = JSON.parse(readFileSync(join(cdir, "session.json"), "utf8")); } catch { own = null; }
      if (own && own.customer !== customer) own = null;
      note = `sessione riusata: ora è di ${session.customer}; costruito dal registro di ${customer} (scope ${opts.scope ? "da --scope" : own?.scope ? "dal session.json di " + customer : "assente"})`;
    }
    const scope = String(opts.scope ?? own?.scope ?? "").toUpperCase();
    const r = atlasBuild({ ws, customer, scope, sid: String(sid) });
    console.log(JSON.stringify({ ok: true, customer, scope, ...(note ? { note } : {}), pages: r.pages, written: r.written.length, skipped: r.skipped.length, updated: r.updated.length, errors: r.errors, modules: r.modules, effects: r.effects, todo: r.todo, ...(asJson ? { written_items: r.written, skipped_items: r.skipped } : {}) }));
    return 0;
  } catch (err) {
    if (err instanceof AtlasWriteError) return fail(asJson, err.code, err.message);
    return fail(asJson, 2, `errore di sistema: ${err?.message ?? err}`);
  }
}

if (isMain(import.meta.url)) process.exit(await main(process.argv.slice(2)));
