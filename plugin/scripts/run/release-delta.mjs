// release-delta (§27.3, §30.1; 10/12/2026, ciclo 3 di bug fixing): genera customers/<C>/releases/<R>/delta.yaml, il delta
// della release che `select-suite --suite delta --release <R>` (/nrt plan) legge e che failure-triage incrocia (DT-001,
// delta_crosscheck). Prima nessuno script lo scriveva. Ingresso: i codici dichiarati cambiati nella release (note di
// rilascio lette dal consulente) con --changed a,b,c o --changed-file <yaml> (changed: [...] o un elenco).
//   - unione senza doppioni con il delta esistente (rieseguire non duplica; `added` dice cosa è entrato ora);
//   - codici di forma non valida: scartati e riportati in `rejected`; codici non trovati nel kb del cliente o di prodotto:
//     conservati (il kb può essere indietro sulla release) e riportati in `unknown`; entrambi in `warnings`. La
//     generazione prosegue con ciò che è valido; nessun codice valido ⇒ exit 1, nulla scritto.
//   - --run <RUN>: copia il delta anche nel dossier del run (runs/<RUN>/delta.yaml), il solo posto che failure-triage legge
//     (select-suite lo fa da sé quando scrive il manifest con --release).
//
// CLI: node scripts/run/release-delta.mjs --release <R> (--changed <c1,c2> | --changed-file <file.yaml>) [--run <RUN>]
//      [--customer C] [--dry-run] [--workspace <dir>] [--json]
// Exit: 0 scritto · 1 argomenti non validi o nessun codice valido · 2 errore di sistema.
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { parseArgs, fail } from "../lib/args.mjs";
import { isMain } from "../lib/is-main.mjs";
import { writeFileAtomic } from "../../hooks/lib/fsx.mjs";
import { workspaceCustomer } from "./fixtures.mjs";
import { confineInputs } from "../lib/text-file.mjs";
import { runRefusal } from "../lib/run-code.mjs";
import { isValidCode } from "../kb/codes.mjs";

export class DeltaError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
// Nome della release: niente separatori di percorso né risalite (diventa una cartella sotto releases/).
export const RELEASE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const releaseRefusal = (r) => (typeof r === "string" && RELEASE_RE.test(r) && !r.includes("..") ? null : `release non valida: ${JSON.stringify(r)} (lettere, cifre, . _ -; niente separatori di percorso)`);
export const deltaFile = (ws, customer, release) => join(ws, "customers", customer, "releases", release, "delta.yaml");

export function readDelta(ws, customer, release) {
  const f = deltaFile(ws, customer, release);
  if (!existsSync(f)) return null;
  const d = YAML.parse(readFileSync(f, "utf8"));
  return d && typeof d === "object" ? d : null;
}

// Esistenza nel kb: DB del cliente (items e registri) e kb di prodotto, con lo stesso predicato della validazione delle
// lezioni; senza DB si cercano i file sotto kb/. Un errore nel controllo non ferma la generazione (codice "non verificato").
async function existsInKb(ws, customer) {
  const root = join(ws, "customers", customer);
  const dbFile = join(root, "knowledge.db");
  if (existsSync(dbFile)) {
    try {
      const { default: Database } = await import("../kb/sqlite.mjs");
      const { kbExistsFromDb } = await import("../kb/lesson.mjs");
      const db = new Database(dbFile, { readonly: true, fileMustExist: true });
      const has = kbExistsFromDb(db, root);
      return { has, close: () => { has.close?.(); db.close(); } };
    } catch { /* indice illeggibile: si ripiega sui file */ }
  }
  const { readdirSync } = await import("node:fs");
  const names = new Set();
  const walk = (d) => { let es = []; try { es = readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { if (e.isDirectory()) walk(join(d, e.name)); else if (/\.ya?ml$/.test(e.name)) names.add(e.name.replace(/\.ya?ml$/, "")); } };
  walk(join(root, "kb")); walk(join(ws, "product", "kb"));
  return { has: (c) => names.has(c), close: () => {} };
}

export async function releaseDelta(ws, { customer, release, changed = [], run = null, dryRun = false, now = new Date() }) {
  const bad = releaseRefusal(release);
  if (bad) throw new DeltaError(1, bad);
  if (run) { const r = runRefusal(ws, customer, run); if (r) throw new DeltaError(1, r); }
  const warnings = [];
  const input = [...new Set(changed.map((c) => String(c ?? "").trim()).filter(Boolean))];
  const rejected = input.filter((c) => !isValidCode(c));
  const valid = input.filter((c) => isValidCode(c));
  if (rejected.length) warnings.push(`codici di forma non valida scartati: ${rejected.join(", ")}`);
  if (!valid.length) throw new DeltaError(1, `nessun codice valido fra quelli dichiarati cambiati${rejected.length ? ` (scartati: ${rejected.join(", ")})` : ""}`);
  let prev = null;
  try { prev = readDelta(ws, customer, release); } catch (err) { warnings.push(`delta esistente illeggibile, riscritto da capo: ${err?.message ?? err}`); }
  const before = new Set(Array.isArray(prev?.changed) ? prev.changed.filter((c) => typeof c === "string") : []);
  const added = valid.filter((c) => !before.has(c));
  const merged = [...new Set([...before, ...valid])].sort();
  // esistenza nel kb riverificata su tutto il delta: un codice entrato nel kb dopo la prima generazione esce da unknown
  const kb = await existsInKb(ws, customer);
  let missing = [];
  try { missing = merged.filter((c) => !kb.has(c)); } catch (err) { warnings.push(`esistenza nel kb non verificata: ${err?.message ?? err}`); } finally { kb.close(); }
  const unknown = valid.filter((c) => missing.includes(c));
  if (unknown.length) warnings.push(`codici non trovati nel kb (conservati nel delta, da verificare): ${unknown.join(", ")}`);
  const doc = {
    release, customer, generated_by: "release-delta", generated_at: prev?.generated_at ?? now.toISOString(), updated_at: now.toISOString(),
    changed: merged, ...(missing.length ? { unknown: missing } : {}),
  };
  const file = deltaFile(ws, customer, release);
  const rel = `releases/${release}/delta.yaml`;
  let runFile = null;
  if (!dryRun) {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileAtomic(file, YAML.stringify(doc));
    if (run) { runFile = copyDeltaToRun(ws, customer, run, doc); }
  }
  return { release, file: dryRun ? null : rel, run_file: runFile, delta: doc, added, rejected, unknown, warnings, dry_run: !!dryRun };
}

// Copia del delta nel dossier del run: failure-triage legge solo runs/<RUN>/** (allowed_paths della cella).
export function copyDeltaToRun(ws, customer, run, doc) {
  const bad = runRefusal(ws, customer, run);
  if (bad) throw new DeltaError(1, bad);
  const dir = join(ws, "customers", customer, "runs", run);
  mkdirSync(dir, { recursive: true });
  writeFileAtomic(join(dir, "delta.yaml"), YAML.stringify({ ...doc, copied_at: new Date().toISOString() }));
  return `runs/${run}/delta.yaml`;
}

const HELP = `uso: node scripts/run/release-delta.mjs --release <R> (--changed <c1,c2> | --changed-file <file.yaml>) [--run <RUN>]
       [--customer C] [--dry-run] [--workspace <dir>] [--json] [--help]

Scrive customers/<C>/releases/<R>/delta.yaml (changed: i codici cambiati nella release) per select-suite --suite delta e
failure-triage; unione senza doppioni con il delta esistente. Codici di forma non valida scartati, codici non trovati nel
kb conservati: entrambi riportati (rejected, unknown, warnings). --run copia il delta nel dossier del run.

Exit code: 0 scritto · 1 argomenti non validi o nessun codice valido · 2 errore di sistema.`;

export async function run(argv, env = process.env) {
  const { opts } = parseArgs(argv, { flags: ["dry-run"] });
  const asJson = !!opts.json;
  if (opts.help) { console.log(HELP); return 0; }
  { const bad = confineInputs(opts, ["changed-file"], { env }); if (bad) return fail(asJson, 1, bad); }
  if (!opts.release) return fail(asJson, 1, "richiesto --release <R>");
  if (!opts.changed && !opts["changed-file"]) return fail(asJson, 1, "richiesto --changed <c1,c2> o --changed-file <file.yaml>");
  const { ws, customer } = workspaceCustomer(opts, env);
  if (!customer) return fail(asJson, 1, "cliente non determinato: --customer <C>");
  try {
    let changed = typeof opts.changed === "string" ? opts.changed.split(",") : [];
    if (opts["changed-file"]) {
      let y;
      try { y = YAML.parse(readFileSync(opts["changed-file"], "utf8")); } catch (err) { return fail(asJson, 1, `--changed-file illeggibile: ${err?.message ?? err}`); }
      const list = Array.isArray(y) ? y : Array.isArray(y?.changed) ? y.changed : null;
      if (!list) return fail(asJson, 1, "--changed-file: atteso un elenco di codici o changed: [...]");
      changed = [...changed, ...list.map(String)];
    }
    const r = await releaseDelta(ws, { customer, release: opts.release, changed, run: opts.run ?? null, dryRun: !!opts["dry-run"] });
    console.log(asJson ? JSON.stringify({ ok: true, ...r }) : [`${r.release}: ${r.delta.changed.length} codici cambiati${r.file ? ` → ${r.file}` : " (dry-run)"}${r.run_file ? ` e ${r.run_file}` : ""}`, ...r.warnings.map((w) => `  attenzione: ${w}`)].join("\n"));
    return 0;
  } catch (err) {
    if (err instanceof DeltaError) return fail(asJson, err.code, err.message);
    return fail(asJson, 2, `errore di sistema: ${err?.message ?? err}`);
  }
}

if (isMain(import.meta.url)) run(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e); process.exitCode = 2; });
