// Digestione settimanale (§22, §45.6) — WP09d. Orchestratore:
//   lock knowledge.lock su product/ e su ogni cliente → collect (sola lettura) → pseudonimizzazione → align →
//   portability (+ CTR di prodotto → CL-PRT) → outcomes-rates → calibrate --propose (≥ 10 DEC) → promote-candidates →
//   decay → report → reindex di product/ e di ogni cliente → unlock.
// Non sposta dati di business fra clienti, non promuove (i candidati attendono `APPROVO PROMOZIONE <codice>` e
// `kb promote --to product`), non cancella, non cambia una DT (le proposte di calibrazione restano proposte).
// Scritture: product/digest/<settimana>/ (report e candidati PSEUDONIMIZZATI), customers/<C>/digest/<settimana>/
// (la corrispondenza privata candidato → codici del cliente e le proposte di calibrazione del cliente), i contatori dei
// cluster vuoti (recordDigest) e l'indice (reindex).
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import YAML from "yaml";
import { withLock } from "../kb/lock.mjs";
import { openDb } from "../kb/db.mjs";
import { reindex } from "../kb/reindex.mjs";
import { recordDigest } from "../kb/cluster.mjs";
import { collect, listCustomers, isoWeek, openReadonly } from "./collect.mjs";
import { align } from "./align.mjs";
import { portability } from "./portability.mjs";
import { promoteCandidates } from "./promote-candidates.mjs";
import { decay } from "./decay.mjs";
import { buildReport, renderReport } from "./report.mjs";
import { rates } from "./outcomes-rates.mjs";
import { calibrate } from "./calibrate.mjs";
import { pseudonymizer, saltFrom, PseudonymError } from "./pseudonymize.mjs";
import { customerNames } from "../kb/lifecycle.mjs";
import { parseArgs, fail } from "../lib/args.mjs";
import { isMain } from "../lib/is-main.mjs";

export const LOCK_TTL_MS = 30 * 60000;
const OPEN_CTR = new Set(["aperto", "aperta", "open", "irrisolta"]);

// Lock annidati: product/ poi ogni cliente in ordine (sempre lo stesso ordine: niente stalli fra due digestioni).
async function withLocks(dirs, fn) {
  if (!dirs.length) return fn();
  const [d, ...rest] = dirs;
  mkdirSync(d, { recursive: true });
  return withLock(d, "knowledge", LOCK_TTL_MS, () => withLocks(rest, fn));
}

function previousDisproved(ws, week) {
  const dir = join(ws, "product", "digest");
  if (!existsSync(dir)) return null;
  try {
    const weeks = readdirSync(dir).filter((x) => /^\d{4}-W\d{2}$/.test(x) && x < week).sort();
    const last = weeks.at(-1);
    if (!last) return null;
    return JSON.parse(readFileSync(join(dir, last, "report.json"), "utf8")).decisions?.disproved_pct ?? null;
  } catch { return null; }
}

export async function weekly({ ws, now = new Date(), env = process.env, customers = listCustomers(ws) } = {}) {
  const salt = saltFrom(env);
  const week = isoWeek(now);
  const dirs = [join(ws, "product"), ...customers.map((c) => join(ws, "customers", c))];
  return withLocks(dirs, async () => {
    // 2 NORMALIZZAZIONE (prima della raccolta): token per clienti, persone, fornitori, documenti.
    // 10/12/2026 (ciclo di bug fixing 4): un cliente con il profilo illeggibile non si raccoglie (i suoi nomi non sarebbero
    // pseudonimizzati in product/): saltato e tracciato, gli altri proseguono (prima: profilo saltato in silenzio)
    const names = { customerNames: [], people: [], suppliers: [] };
    const unnamed = [];
    for (const c of customers) {
      try { const n = customerNames(ws, c); for (const k of Object.keys(names)) names[k].push(...n[k]); } catch (err) { unnamed.push({ customer: c, error: String(err?.message ?? err) }); }
    }
    const ps = pseudonymizer({ salt, customers, ...names });
    // 1 RACCOLTA (sola lettura)
    const named = customers.filter((c) => !unnamed.some((u) => u.customer === c));
    const data = collect(ws, { customers: named, window: { from: week.from, to: week.to } });
    data.errors.push(...unnamed.map((u) => ({ ...u, step: "pseudonimizzazione" })));
    const tok = (c) => ps.token("customer", c);
    const cond = (c) => (c ? { ...c, customers: c.customers.map(tok) } : null);
    // 3-5 ALLINEAMENTO, PORTABILITÀ, CONTRADDIZIONI
    const items = Object.values(data.customers).flatMap((d) => d.items);
    const openCtr = new Set(Object.values(data.customers).flatMap((d) => d.contradictions.filter((x) => OPEN_CTR.has(String(x.status ?? "").toLowerCase()) || (x.status == null && x.resolution == null)).flatMap((x) => [x.a_code, x.b_code])));
    const groups = align(items);
    for (const g of groups) g.portability = portability(g, { openCtr });
    const multi = groups.filter((g) => g.portability.observed >= 2);
    const ctr = multi.filter((g) => g.portability.ctr_proposal).map((g) => ({ key: ps.text(g.key), cluster: g.portability.ctr_proposal.cluster, facet: g.portability.facet,
      customers: g.portability.ctr_proposal.customers.map(tok), confirming: g.portability.confirming.map(tok), contradicting: g.portability.contradicting.map(tok), note: g.portability.ctr_proposal.note }));
    const clustersNew = multi.filter((g) => ["condizionata", "universale"].includes(g.portability.class)).map((g) => ({ key: ps.text(g.key), cluster: g.portability.cluster_proposal, class: g.portability.class }));
    // 8 ESITI: tassi per (DT, cliente) — i priori di dt-eval --priors auto li leggono dal registro
    const outcomeRates = {};
    // 9 CALIBRAZIONE: proposte per cliente (≥ 10 DEC verificate per tabella), nella cartella del cliente
    const calibration = [];
    // 18/11/2026 (ciclo di bug fixing): errori per cliente (raccolta, esiti e calibrazione, reindex) tracciati e
    // pseudonimizzati; il cliente in errore è saltato in quel passo, gli altri proseguono (prima: exit 2 per tutti)
    const failedIn = new Set(data.errors.map((e) => e.customer));
    const errors = data.errors.map((e) => ({ customer: tok(e.customer), step: e.step, error: ps.text(e.error) }));
    for (const c of customers) {
      if (failedIn.has(c)) continue;
      let db = null;
      try {
        db = openReadonly(join(ws, "customers", c, "knowledge.db"));
        if (!db) continue;
        let tables = [];
        try { tables = db.prepare("select distinct table_code as t from decisions where table_code is not null order by t").all().map((r) => r.t); } catch { tables = []; }
        outcomeRates[tok(c)] = Object.fromEntries(tables.map((t) => [t, rates(db, { table: t })]));
        if (tables.length) {
          const r = calibrate(db, { outDir: join(ws, "customers", c, "digest", week.id, "calibration"), at: now.toISOString() });
          for (const p of r.proposals) calibration.push({ ...p, customer: tok(c), supporting_decs: p.supporting_decs.map((x) => ps.text(x)), file: undefined, filters: undefined, excluded: p.excluded ? p.excluded.length : undefined });
          // perf-2: le tabelle in errore nella calibrazione di questo cliente sono tracciate (pseudonimizzate), le altre proseguono
          for (const e of r.errors ?? []) errors.push({ customer: tok(c), step: `calibrazione ${e.table}`, error: ps.text(e.error) });
        }
      } catch (err) { errors.push({ customer: tok(c), step: "esiti e calibrazione", error: ps.text(String(err?.message ?? err)) }); }
      finally { try { db?.close(); } catch { /* già chiuso */ } }
    }
    // 6 PROMOZIONE: candidati in attesa di approvazione
    const cand = promoteCandidates(groups, { openCtr, week: week.id });
    // 11 DECADIMENTO
    const dec = decay(data);
    // REPORT (pseudonimizzato)
    const allDecs = Object.values(data.customers).flatMap((d) => d.decisions);
    const report = buildReport({
      week: week.id, errors,
      candidates: cand.candidates.map((c) => ({ id: c.id, key: ps.text(c.key), class: c.class, p: c.p, condition: cond(c.condition), customers: [...new Set(c.members.map((m) => tok(m.customer)))] })),
      ctr, clusters_new: clustersNew, decay: { items: dec.items, clusters: dec.clusters },
      epistemic: Object.values(data.customers).flatMap((d) => d.epistemic), decisions: allDecs, previous_disproved_pct: previousDisproved(ws, week.id),
      sessions: Object.values(data.customers).flatMap((d) => d.sessions), calibration,
      checks: Object.values(data.customers).reduce((a, d) => ({ total: a.total + d.checks.total, new: a.new + d.checks.new }), { total: 0, new: 0 }),
    });
    const text = renderReport(report);
    // Scritture: product/ solo pseudonimizzato; la corrispondenza reale resta nella cartella del cliente.
    const pdir = join(ws, "product", "digest", week.id);
    mkdirSync(join(pdir, "candidates"), { recursive: true });
    writeFileSync(join(pdir, "competence-report.md"), text);
    writeFileSync(join(pdir, "report.json"), JSON.stringify({ ...report, outcome_rates: outcomeRates, excluded: cand.excluded.map((e) => ({ key: ps.text(e.key), reason: ps.text(e.reason) })) }, null, 2) + "\n");
    for (const c of cand.candidates) {
      writeFileSync(join(pdir, "candidates", `${c.id}.yaml`), YAML.stringify({ id: c.id, key: ps.text(c.key), type: c.type, scope: c.scope, class: c.class, condition: cond(c.condition), p: c.p,
        quality_class: c.quality_class, dt: c.dt, status: c.status, members: c.members.map((m) => ({ customer: tok(m.customer), item: ps.token("item", m.code) })),
        next: "in ogni sessione del cliente: `APPROVO PROMOZIONE <codice>` dell'utente, poi `kb promote <codice> --customer <C> --to product --approval <token>`" }));
    }
    for (const c of customers) {
      const mine = cand.candidates.map((x) => ({ id: x.id, class: x.class, p: x.p, items: x.members.filter((m) => m.customer === c).map((m) => m.code) })).filter((x) => x.items.length);
      if (!mine.length) continue;
      const cdir = join(ws, "customers", c, "digest", week.id);
      mkdirSync(cdir, { recursive: true });
      writeFileSync(join(cdir, "candidates.yaml"), YAML.stringify({ week: week.id, customer: c, candidates: mine }));
    }
    // 7 CLUSTER (contatori delle digestioni vuote) e 12 REINDEX
    const reindexed = {};
    const before = errors.length;
    for (const [name, root] of [["product", join(ws, "product")], ...customers.map((c) => [c, join(ws, "customers", c)])]) {
      const dbf = join(root, "knowledge.db");
      if (!existsSync(dbf) && !existsSync(join(root, "kb"))) continue;
      const key = name === "product" ? name : tok(name);
      if (name !== "product" && failedIn.has(name)) { reindexed[key] = { skipped: "raccolta non riuscita" }; continue; }
      try {
        const db = openDb(dbf);
        try { recordDigest(db, { now: now.toISOString() }); } finally { db.close(); }
        const st = reindex(root, dbf);
        reindexed[key] = { scanned: st.scanned, upserted: st.upserted, deprecated: st.deprecated };
        // 10/12/2026 (ciclo di bug fixing 4): item e unità non indicizzati (prima: ignorati, il reindex risultava pulito)
        if (st.errors?.length) {
          reindexed[key].errors = st.errors.length;
          errors.push({ customer: key, step: "reindex", error: ps.text(`${st.errors.length} file non indicizzati, per esempio ${st.errors.slice(0, 3).map((e) => `${e.code ?? e.file}: ${String(e.error).split("\n")[0]}`).join("; ")}`.slice(0, 400)) });
        }
      } catch (err) {
        reindexed[key] = { error: true };
        errors.push({ customer: key, step: "reindex", error: ps.text(String(err?.message ?? err)) });
      }
    }
    // errori del reindex: il report (già scritto) si aggiorna perché li riporti
    let out = text;
    if (errors.length > before) {
      out = renderReport(report);
      writeFileSync(join(pdir, "competence-report.md"), out);
      writeFileSync(join(pdir, "report.json"), JSON.stringify({ ...report, outcome_rates: outcomeRates, excluded: cand.excluded.map((e) => ({ key: ps.text(e.key), reason: ps.text(e.reason) })) }, null, 2) + "\n");
    }
    return { week: week.id, customers: customers.map(tok), groups: groups.length, multi_customer_groups: multi.length, candidates: report.promotions_pending, excluded: cand.excluded.length,
      ctr: ctr.length, calibration: calibration.length, decay: { items: dec.items, clusters: dec.clusters.length }, report_file: join(pdir, "competence-report.md"), reindexed, errors, text: out };
  });
}

export const HELP = `uso: learn digest-weekly [--workspace <dir>] [--date YYYY-MM-DD] [--json] [--help]

Digestione settimanale (§22, §45.6): lock su product/ e su ogni cliente; raccolta in sola lettura; pseudonimizzazione
(sale SOLO da JVC_PSEUDO_SALT); allineamento; portabilità (DT-006) e CTR di prodotto; tassi di esito; proposte di
calibrazione (≥ 10 DEC); candidati S (DT-010) in attesa di approvazione; decadimenti; competence report
(product/digest/<settimana>/competence-report.md); reindex; unlock. Non promuove, non cancella.

Un cliente in errore (profilo illeggibile, DB illeggibile, reindex) è saltato in quel passo e tracciato in errors
(pseudonimizzato); gli altri si digeriscono e il report si scrive comunque.

Exit code: 0 ok · 1 argomenti non validi · 2 errore di sistema, oppure digestione parziale (errors non vuoto: ok:false,
partial:true) · 3 rifiutato (sale assente, lock attivo).`;

export async function run(argv, env = process.env) {
  const { opts } = parseArgs(argv);
  const asJson = !!opts.json;
  if (opts.help) { console.log(HELP); return 0; }
  const ws = resolve(opts.workspace || env.JVC_WORKSPACE || env.CLAUDE_PROJECT_DIR || process.cwd());
  const now = opts.date ? new Date(`${opts.date}T12:00:00Z`) : new Date();
  if (Number.isNaN(now.getTime())) return fail(asJson, 1, `data non valida: ${opts.date}`);
  try {
    const r = await weekly({ ws, now, env });
    // 10/12/2026 (ciclo di bug fixing 4): con errori per cliente la digestione è parziale ⇒ ok:false, partial:true, exit 2
    // e una riga su stderr (prima: ok:true ed exit 0, gli errori solo dentro il report)
    const partial = r.errors.length > 0;
    if (asJson) { const { text, ...rest } = r; console.log(JSON.stringify({ ok: !partial, ...(partial ? { partial: true } : {}), ...rest })); } else console.log(r.text);
    if (partial) console.error(`digestione parziale: ${r.errors.length} errori (${[...new Set(r.errors.map((e) => `${e.customer}: ${e.step}`))].join("; ")}) — vedi errors nel report`);
    return partial ? 2 : 0;
  } catch (err) {
    if (err instanceof PseudonymError) return fail(asJson, 3, err.message);
    if (/lock attivo/.test(String(err?.message))) return fail(asJson, 3, `${err.message}: un'altra digestione è in corso (admin lock per vederlo)`);
    return fail(asJson, 2, `errore di sistema: ${err?.message ?? err}`);
  }
}

// competence-report: l'ultimo report scritto (o quello di --week).
export async function runReport(argv, env = process.env) {
  const { opts } = parseArgs(argv);
  const asJson = !!opts.json;
  if (opts.help) { console.log("uso: learn competence-report [--week YYYY-Www] [--workspace <dir>] [--json]"); return 0; }
  const ws = resolve(opts.workspace || env.JVC_WORKSPACE || env.CLAUDE_PROJECT_DIR || process.cwd());
  const dir = join(ws, "product", "digest");
  const weeks = existsSync(dir) ? readdirSync(dir).filter((x) => /^\d{4}-W\d{2}$/.test(x)).sort() : [];
  // 18/11/2026 (ciclo di bug fixing): --week è una settimana ISO, non un percorso (prima join(dir, --week) leggeva fuori)
  if (opts.week != null && !/^\d{4}-W\d{2}$/.test(String(opts.week))) return fail(asJson, 1, `settimana non valida: ${opts.week} (AAAA-Www, es. 2026-W47)`);
  const week = opts.week ?? weeks.at(-1);
  if (!week || !existsSync(join(dir, week, "report.json"))) return fail(asJson, 1, "nessun competence report: esegui learn digest-weekly");
  if (asJson) console.log(JSON.stringify({ ok: true, week, report: JSON.parse(readFileSync(join(dir, week, "report.json"), "utf8")) }));
  else console.log(readFileSync(join(dir, week, "competence-report.md"), "utf8"));
  return 0;
}

if (isMain(import.meta.url)) run(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e); process.exitCode = 2; });
