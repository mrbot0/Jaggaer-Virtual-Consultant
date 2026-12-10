// Lezioni (§21): parsing della forma fissa (frontmatter + otto sezioni) e validazione di §21.2
// con DT-004. Gli esiti, nell'ordine in cui la ragione viene riportata:
//   forma (frontmatter, otto sezioni, codici esistenti) → rejected: forma
//   §7 vuota                                             → rejected (la 7 è il test di serietà)
//   esiti attesi mancanti per una DEC con effetti        → rejected: non verificabile
//   analysis/, altri clienti, altro scope senza handoff  → rejected: confine
//   sorprese / ipotesi rifiutate non citate in §3        → rejected: non fondata (§17.3 narrazione a posteriori)
//   §7 incoerente con l'ipotesi di portabilità           → rejected: portabilità
//   duplicato di una lezione validata                    → merged (+1 conferma)
//   nessun artefatto candidato                           → validated: inerte
// La lezione la scrive l'agente; lo stato lo cambia solo questo script (§29.6).
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "./sqlite.mjs";
import { sessionDir, isSafeSessionId } from "../../hooks/lib/workspace.mjs";
import { checkSessionText } from "../../hooks/lib/session-state.mjs";
import YAML from "yaml";
import { validateWith } from "../lib/schemas.mjs";
import { evaluate, loadTable, writeDecision } from "../decide/dt-eval.mjs";
import { parseCode } from "./codes.mjs";
import { openDb } from "./db.mjs";
import { declareExpected } from "../digest/outcomes.mjs";
import { parseArgs, fail } from "../lib/args.mjs";
import { isMain } from "../lib/is-main.mjs";
import { rootFromDb } from "../lib/root-from-db.mjs";

export const SECTION_TITLES = ["Contesto", "Cosa ho tentato", "Cosa ho osservato", "Decisioni prese", "Esito", "Lezione",
  "Cosa NON generalizzerei", "Domande aperte"];
export const ITEM_CODE_RE = /\b[SCL]\.[A-Z0-9]{3,4}\.[A-Z0-9]{3}\.[A-Z]{3}\.(?:\d{4}|[1-9]\d{4})(?:\.v\d+)?\b/g;
const RUN_CODE_RE = /\b(?:NRT|RUN|SES)\.([A-Z0-9]{3,4})\./g;
const ANALYSIS_TYPES = new Set(["PAT", "PBK", "BRF", "RUL"]);
const EMPTY_WORDS = /^(nessun[oa]?|niente|n\/?a|-|—|\.{3}|…|tbd|todo)\.?$/i;

// "agent: x · session: y" → due righe (§21.1 usa più chiavi per riga).
function expandCompact(yamlText) {
  return yamlText.split("\n").map((line) => (/^[A-Za-z_][\w]*:\s/.test(line) ? line.split(/ · (?=[A-Za-z_][\w]*:\s)/).join("\n") : line)).join("\n");
}

export function parseLesson(md) {
  const errors = [];
  const text = String(md ?? "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/.exec(text);
  let frontmatter = null;
  let body = text;
  if (!m) errors.push("frontmatter assente");
  else {
    body = m[2];
    try {
      frontmatter = YAML.parse(expandCompact(m[1]));
      if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) { errors.push("frontmatter non è una mappa"); frontmatter = null; }
    } catch (e) { errors.push(`frontmatter YAML non valido: ${e.message}`); }
  }
  const sections = {};
  const titles = {};
  const re = /^##\s+(\d)\.\s*(.*)$/gm;
  const heads = [...body.matchAll(re)];
  heads.forEach((h, i) => {
    const start = h.index + h[0].length;
    const end = i + 1 < heads.length ? heads[i + 1].index : body.length;
    if (sections[h[1]] !== undefined) errors.push(`sezione ${h[1]} duplicata`);
    sections[h[1]] = body.slice(start, end).replace(/^\n/, "").trimEnd();
    titles[h[1]] = h[2].trim();
  });
  return { frontmatter, sections, titles, body, errors };
}

export function sectionEmpty(text) {
  const t = String(text ?? "").replace(/<!--[\s\S]*?-->/g, "").trim();
  return t === "" || EMPTY_WORDS.test(t);
}

const normalize = (s) => String(s ?? "").replace(/<!--[\s\S]*?-->/g, "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9.]+/g, " ").trim();
const codesIn = (s) => [...new Set(String(s ?? "").match(ITEM_CODE_RE) ?? [])];

export function subjectOf(lesson) {
  return lesson.frontmatter?.subject ?? codesIn(lesson.sections?.[1])[0] ?? lesson.frontmatter?.task ?? null;
}

// Reason in ordine di brief/§21.2; `code` = etichetta dell'esito (rejected: <code>).
// sessionError: la sessione della lezione non si è potuta leggere → la fondatezza (§17.3) non è verificabile.
export function validateLesson(lesson, { kbExists = () => true, sessionSurprises = 0, hypotheses = null, sessionError = null, validatedLessons = [], hasEffects = () => true } = {}) {
  const l = typeof lesson === "string" ? parseLesson(lesson) : lesson;
  const fm = l.frontmatter ?? {};
  const reasons = [];
  const add = (code, detail) => reasons.push({ code, detail });
  const lessonId = fm.id ?? null;
  const own = lessonId ? parseCode(lessonId) : null;
  const allText = `${YAML.stringify(fm)}\n${l.body ?? ""}`;

  // forma
  for (const e of l.errors ?? []) add("forma", e);
  const v = validateWith("lesson.schema.json", fm);
  if (!v.ok) for (const e of v.errors) add("forma", `frontmatter: ${e}`);
  for (let n = 1; n <= 8; n++) if (l.sections?.[n] === undefined) add("forma", `sezione ${n} (${SECTION_TITLES[n - 1]}) mancante`);
  const missing = codesIn(allText).filter((c) => c !== lessonId && !kbExists(c));
  if (missing.length) add("forma", `codici inesistenti: ${missing.join(", ")}`);
  // §7
  const s7empty = l.sections?.[7] !== undefined && sectionEmpty(l.sections[7]);
  if (s7empty) add("§7 vuota", "la sezione 7 (cosa NON generalizzerei) è vuota");
  // esiti attesi
  const declared = new Set((fm.expected_outcomes ?? []).filter((e) => e && typeof e.expect === "string" && e.expect.trim()).map((e) => e.decision));
  const undeclared = (fm.decision_refs ?? []).filter((d) => hasEffects(d) && !declared.has(d));
  if (undeclared.length) add("non verificabile", `esito atteso mancante per ${undeclared.join(", ")}`);
  // confini
  const bodyAndFm = allText;
  if (/(^|[\s/\\`'"(])analysis[/\\]/i.test(bodyAndFm)) add("confine", "cita analysis/ (dominio analitico)");
  const codes = codesIn(bodyAndFm);
  for (const c of codes) {
    const p = parseCode(c);
    if (!p) continue;
    if (ANALYSIS_TYPES.has(p.type)) add("confine", `cita ${c} (${p.type}: dominio analitico)`);
    else if (own && p.customer !== "STD" && p.customer !== own.customer) add("confine", `cita ${c} di un altro cliente`);
  }
  for (const mm of bodyAndFm.matchAll(RUN_CODE_RE)) if (own && mm[1] !== own.customer && mm[1] !== "STD") add("confine", `cita ${mm[0]}… di un altro cliente`);
  if (own) {
    const hasHandoff = codes.some((c) => parseCode(c)?.type === "HND");
    const outOfScope = codes.filter((c) => { const p = parseCode(c); return p && p.scope !== own.scope && p.scope !== "XSC" && !ANALYSIS_TYPES.has(p.type); });
    if (outOfScope.length && !hasHandoff) add("confine", `fuori scope senza handoff: ${outOfScope.join(", ")}`);
  }
  // fondatezza (§17.3): la lezione non racconta una linea retta che non c'è stata
  const s3 = l.sections?.[3] ?? "";
  if (sessionError) add("non fondata", `fondatezza non verificabile: ${sessionError}`);
  const surprisesCount = Number(sessionSurprises) || 0;
  if (surprisesCount > 0) {
    if ((fm.surprises ?? 0) < surprisesCount) add("non fondata", `la sessione ha registrato ${surprisesCount} sorprese, la lezione ne dichiara ${fm.surprises ?? 0}`);
    if (!/\b(?:[SCL]\.[A-Z0-9]{3,4}\.[A-Z0-9]{3}\.)?(?:OBS|CTR)\.(?:\d{4}|[1-9]\d{4})\b/.test(s3)) add("non fondata", "la §3 non cita nessuna OBS/CTR delle sorprese di sessione");
  }
  const refuted = (Array.isArray(hypotheses) ? hypotheses : hypotheses?.hypotheses ?? []).filter((h) => h.status === "refuted");
  const narrative = `${s3}\n${l.sections?.[4] ?? ""}\n${l.sections?.[6] ?? ""}`;
  for (const h of refuted) if (!new RegExp(`\\b${h.id}\\b`).test(narrative)) add("non fondata", `l'ipotesi rifiutata ${h.id} non compare nella lezione`);
  // portabilità: §7 coerente con l'ipotesi
  const ph = fm.portability_hypothesis;
  if (ph?.class === "condizionata" && ph.condition && !s7empty) {
    const tokens = String(ph.condition).match(/\bCL-[A-Z-]+-\d{3}\b|\bF(?:1[0-5]|[1-9])\b/g);
    const s7 = normalize(l.sections?.[7]);
    const coherent = tokens?.length
      ? tokens.some((t) => (l.sections?.[7] ?? "").includes(t))
      : normalize(ph.condition).split(" ").filter((w) => w.length >= 4).some((w) => s7.includes(w));
    if (!coherent) add("portabilità", `la §7 non cita la condizione dell'ipotesi condizionata (${ph.condition})`);
  }
  // novità
  const subj = subjectOf(l);
  const s6 = normalize(l.sections?.[6]);
  const dup = validatedLessons.map((x) => (typeof x === "string" ? parseLesson(x) : x))
    .find((x) => x.frontmatter?.id !== lessonId && (x.frontmatter?.status ?? "validated") === "validated" && subjectOf(x) === subj && s6 && normalize(x.sections?.[6]) === s6);
  // azionabilità
  const actionable = !!fm.cluster_proposal || (Array.isArray(fm.candidates) && fm.candidates.length > 0)
    || /\b(propo\w*|candidat\w*|CHK)\b/i.test(l.sections?.[6] ?? "");

  const has = (code) => reasons.some((r) => r.code === code);
  const inputs = {
    form_ok: !has("forma") && !has("§7 vuota"),
    grounded: !has("non fondata"),
    boundaries_ok: !has("confine"),
    portability_ok: !has("portabilità"),
    expected_outcomes_declared: !has("non verificabile"),
    novel: !dup,
    actionable,
  };
  const r = evaluate(loadTable("DT-004"), inputs);
  const order = ["forma", "§7 vuota", "non verificabile", "confine", "non fondata", "portabilità"];
  const primary = order.find(has) ?? null;
  const inert = r.combined.includes("inerte");
  const status = r.outcome;
  return {
    status,
    reason: status === "rejected" ? primary : status === "merged" ? "duplicato" : inert ? "inerte" : null,
    reasons,
    inert: status === "validated" && inert,
    merged_into: status === "merged" ? dup.frontmatter.id : null,
    dt: { table: r.table, table_version: r.table_version, outcome: r.outcome, score: r.score, rule: r.rule, inputs: r.inputs, result: r },
  };
}

// ——— CLI: learn validate ———
// 18/11/2026 (ciclo di bug fixing, lezione reale ENEL L.ENEL.XSC.LSN.0001 rifiutata per «forma: codici inesistenti:
// C.ENEL.XSC.PRF.0001»): un codice esiste anche se è un DOC profilato (doc_profiles, in items solo dopo la promozione), la
// bozza del compito in _inbox/<S>/digested/ (kb/ lo scrivono gli script dopo la validazione), una lezione in lessons/ o
// una DEC in decisions/ della cartella del cliente `root` (mai altrove). Stesso predicato per self-check (controllo 1).
// 19/11/2026 (ciclo 5, segnalazione del coordinatore): un codice S (conoscenza standard) non sta nel DB del cliente: si
// cerca nel kb di prodotto del plugin (product/kb, es. S.STD.ADM.CHK.0019 citato da L.AVVA.ADM.LSN.0001, prima «codici
// inesistenti»), nel kb di prodotto del workspace e nell'indice del prodotto (product/knowledge.db, sola lettura).
const PLUGIN_PRODUCT_KB = fileURLToPath(new URL("../../product/kb", import.meta.url));
const filesUnder = (dir, out = new Set()) => {
  let es = [];
  try { es = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of es) { if (e.isDirectory()) filesUnder(join(dir, e.name), out); else if (/\.ya?ml$/.test(e.name)) out.add(e.name.replace(/\.ya?ml$/, "")); }
  return out;
};
function productLookup(root) {
  const up = root ? dirname(root) : null;
  const ws = !root ? null : basename(root) === "product" ? up : basename(up ?? "").toLowerCase() === "customers" ? dirname(up) : null;
  const kbs = [PLUGIN_PRODUCT_KB, ...(ws ? [join(ws, "product", "kb")] : [])];
  const cache = new Map();
  let pdb;
  const productDb = () => {
    if (pdb !== undefined) return pdb;
    pdb = null;
    const f = ws ? join(ws, "product", "knowledge.db") : null;
    if (f && existsSync(f)) { try { pdb = new Database(f, { readonly: true, fileMustExist: true }); } catch { pdb = null; } }
    return pdb;
  };
  const has = (code) => {
    const m = /^S\.[A-Z0-9]{3,4}\.([A-Z0-9]{3})\.([A-Z]{3})\.(?:\d{4}|[1-9]\d{4})(?:\.v\d+)?$/.exec(code);
    if (!m) return false;
    for (const kb of kbs) {
      const dir = m[2] === "HND" ? join(kb, "handoffs") : join(kb, "scopes", m[1]);
      if (!cache.has(dir)) cache.set(dir, filesUnder(dir));
      if (cache.get(dir).has(code)) return true;
    }
    try { return !!productDb()?.prepare("select 1 from items where code=?").get(code); } catch { return false; }
  };
  has.close = () => { try { pdb?.close(); } catch { /* già chiuso */ } };
  return has;
}

export function kbExistsFromDb(db, root = null, { tables = ["items", "decisions", "lessons", "observations", "contradictions", "doc_profiles"] } = {}) {
  const stmts = tables.map((t) => db.prepare(`select 1 from ${t} where code=?`));
  const inbox = root ? (basename(root) === "product" ? join(dirname(root), "_inbox") : join(root, "_inbox")) : null;
  const inProduct = productLookup(root);
  const onDisk = (c) => {
    if (c.startsWith("S.") && inProduct(c)) return true;
    const m = root ? /^[SCL]\.[A-Z0-9]{3,4}\.([A-Z0-9]{3})\.([A-Z]{3})\.(?:\d{4}|[1-9]\d{4})(?:\.v\d+)?$/.exec(c) : null;
    if (!m) return false;
    if (m[2] === "LSN") return existsSync(join(root, "lessons", `${c}.md`));
    if (m[2] === "DEC") return existsSync(join(root, "decisions", `${c}.yaml`));
    return existsSync(join(inbox, m[1], "digested", `${c}.yaml`));
  };
  const exists = (code) => stmts.some((s) => s.get(code)) || onDisk(code);
  exists.close = inProduct.close;
  return exists;
}

export function serializeLesson(fm, body) {
  return `---\n${YAML.stringify(fm).trimEnd()}\n---\n${body.startsWith("\n") ? body.slice(1) : body}`;
}

// La lezione cita la sessione col codice SES (§21.1); le cartelle di sessione sono per session_id di
// runtime (resolveSessionId, workspace.sessionDir: customers/<C>/.sessions/<sid>/). Si cerca prima la
// cartella del riferimento stesso (la lezione cita il sid), poi il session.json il cui `session_code` è
// il riferimento. Stesso predicato di hook e CLI (checkSessionText: JSON + schema + cliente + sid).
// Sessione non trovata o illeggibile → { error }, che la validazione riporta come motivo: mai "0 sorprese".
// 10/12/2026 (ciclo 3 di bug fixing, lezioni reali ENEL L.ENEL.XSC.LSN.0002/0003): senza il codice SES nell'header del
// prompt lo scope-extractor ha scritto `session: <sid> (codice SES non presente nell'header)` e la lezione era rifiutata
// «non fondata: sessione … non trovata». Il riferimento si riconosce anche dentro un testo: prima un codice SES, poi il
// primo token che ha la forma di un session_id; `normalized_from` dice che la forma non era quella canonica (la
// validazione lo traccia). Un testo senza nessuno dei due resta irriconoscibile: nessuna sessione inventata.
export const SES_CODE_RE = /^SES\.[A-Z0-9]{3,4}\.\d{8}\.\d{3}$/;
export function sessionRefOf(raw) {
  if (typeof raw !== "string" || !raw.trim()) return { ref: null };
  const s = raw.trim();
  if (SES_CODE_RE.test(s) || isSafeSessionId(s)) return { ref: s };
  const ses = /\bSES\.[A-Z0-9]{3,4}\.\d{8}\.\d{3}\b/.exec(s)?.[0];
  if (ses) return { ref: ses, normalized_from: s };
  const tok = s.split(/[\s()[\]{},;"'«»]+/).find((t) => isSafeSessionId(t) && /\d/.test(t) && t.length >= 8);
  return tok ? { ref: tok, normalized_from: s } : { ref: null, unrecognized: s };
}

export function resolveLessonSession(root, rawRef, { customer } = {}) {
  const parsedRef = sessionRefOf(rawRef);
  if (parsedRef.unrecognized) return { error: `riferimento di sessione irriconoscibile: «${parsedRef.unrecognized}» (né un codice SES né un session_id)` };
  const ref = parsedRef.ref;
  if (typeof ref !== "string" || !ref) return { error: "la lezione non cita la sessione" };
  const up = dirname(root);
  const base = basename(up).toLowerCase() === "customers" && customer ? dirname(sessionDir(dirname(up), customer, "x")) : join(root, ".sessions");
  const load = (sid) => {
    const file = join(base, sid, "session.json");
    let text;
    try { text = readFileSync(file, "utf8"); } catch (e) { return e.code === "ENOENT" ? null : { error: `session.json della sessione ${sid} illeggibile: ${e.code ?? e.message}` }; }
    const c = checkSessionText(text, { customer, sid });
    return c.ok ? { sid, session: c.session } : { error: `session.json della sessione ${sid} illeggibile: ${c.reason}` };
  };
  let found = isSafeSessionId(ref) ? load(ref) : null;
  if (!found) {
    const unreadable = [];
    let dirs = [];
    try { dirs = readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory() && isSafeSessionId(d.name)).map((d) => d.name).sort(); } catch { dirs = []; }
    for (const sid of dirs) {
      const r = load(sid);
      if (!r) continue;
      if (r.error) { unreadable.push(r.error); continue; }
      if (r.session.session_code === ref) { found = r; break; }
    }
    if (!found) {
      return { error: `sessione ${ref} non trovata in ${base} (né come session_id né come session_code)${unreadable.length ? `; illeggibili: ${unreadable.join("; ")}` : ""}` };
    }
  }
  if (found.error) return found;
  const session = found.session;
  let hypotheses = null;
  const hfile = session.hypotheses_file ? join(root, session.hypotheses_file) : join(base, found.sid, "hypotheses.yaml");
  if (existsSync(hfile)) {
    try { hypotheses = YAML.parse(readFileSync(hfile, "utf8")); } catch (e) { return { error: `registro delle ipotesi della sessione ${found.sid} illeggibile: ${e.message}` }; }
  }
  // compiti di ogni tipo di agente nella sessione (customers/<C>/.sessions/<sid>/agents/<agent_id>.json, scritti dagli hook)
  const tasksByAgent = new Map();
  try {
    for (const f of readdirSync(join(base, found.sid, "agents")).filter((x) => x.endsWith(".json"))) {
      try {
        const a = JSON.parse(readFileSync(join(base, found.sid, "agents", f), "utf8"));
        if (typeof a?.agent_type === "string" && typeof a?.task_id === "string") {
          const t = a.agent_type.replace(/^.*:/, "");
          if (!tasksByAgent.has(t)) tasksByAgent.set(t, new Set());
          tasksByAgent.get(t).add(a.task_id);
        }
      } catch { /* voce illeggibile: non restringe */ }
    }
  } catch { /* nessun registro degli agenti */ }
  const list = Array.isArray(session.surprises) ? session.surprises : [];
  return { sid: found.sid, session_code: typeof session.session_code === "string" ? session.session_code : null, ref,
    ...(parsedRef.normalized_from ? { normalized_from: parsedRef.normalized_from } : {}),
    surprises: list.length, surprise_list: list, tasks_by_agent: tasksByAgent, hypotheses };
}

// 18/11/2026 (ciclo di bug fixing, lezione reale ENEL del customer-profiler rifiutata «non fondata: la sessione ha registrato
// 16 sorprese, la lezione ne dichiara 4»): le 16 sorprese erano di un altro compito (TSK.ENEL.XSC.DIG.0001, il giorno dopo).
// Una sessione ospita i compiti di più agenti: contano le sorprese dei compiti dell'agente della lezione (dal registro degli
// agenti della sessione; quelli citati nella lezione, se ne cita); una sorpresa senza compito conta sempre; senza registro
// degli agenti contano tutte (come prima, per prudenza).
export function lessonSurpriseCount(ctx, fm, text = "") {
  const list = Array.isArray(ctx?.surprise_list) ? ctx.surprise_list : null;
  if (!list) return Number(ctx?.surprises) || 0;
  const own = ctx.tasks_by_agent?.get(String(fm?.agent ?? "")) ?? null;
  if (!own?.size) return list.length;
  const named = [...own].filter((t) => String(text).includes(t));
  const tasks = new Set(named.length ? named : own);
  return list.filter((s) => !s?.task || tasks.has(s.task)).length;
}

// 10/12/2026 (perf-2, fallimenti silenziosi): una lezione che non si legge o la cui validazione va in errore non ferma il
// lotto (prima: eccezione alla prima, nessuna delle successive validata): diventa una voce { code, status: "error",
// error } dei risultati e le altre proseguono; la CLI esce 2 con ok:false, partial:true e l'errore su stderr.
const errLine = (e) => String(e?.message ?? e).split("\n")[0].slice(0, 200);
export function validateLessons(db, root, { session, at = new Date().toISOString(), by = "lesson-validator" } = {}) {
  const dir = join(root, "lessons");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => /^L\..*\.LSN\.(?:\d{4}|[1-9]\d{4})(\.v\d+)?\.md$/.test(f)).sort() : [];
  const failed = [];
  const parsed = [];
  for (const f of files) {
    try { parsed.push({ file: join(dir, f), lesson: parseLesson(readFileSync(join(dir, f), "utf8")) }); } catch (e) { failed.push({ code: f.replace(/\.md$/, ""), status: "error", error: `lezione illeggibile: ${errLine(e)}` }); }
  }
  const validated = parsed.filter((p) => p.lesson.frontmatter?.status === "validated").map((p) => p.lesson);
  const kbExists = kbExistsFromDb(db, root);
  const effectsStmt = db.prepare("select effects from decision_context where decision_code=?");
  // effetti ignoti (NULL: dt-eval senza --effects) contano come effetti: serve l'esito atteso.
  const hasEffects = (dec) => effectsStmt.get(dec)?.effects !== 0;
  const release = (() => { try { return JSON.parse(db.prepare("select value from meta where key='releases'").get()?.value ?? "[]").at(-1) ?? null; } catch { return null; } })();
  const results = [...failed];
  const validateOne = (p) => {
    const fm = p.lesson.frontmatter;
    if (!fm || (fm.status ?? "proposed") !== "proposed") return null;
    const ctx = resolveLessonSession(root, fm.session, { customer: parseCode(fm.id ?? fm.code ?? "")?.customer });
    // --session SES…: vale anche la lezione che cita il sid (o il sid con un commento) di quella sessione
    if (session && fm.session !== session && !(ctx.sid && (ctx.session_code === session || ctx.sid === session))) return null;
    // 19/11/2026 (ciclo 5, segnalazione del coordinatore): `code:` al posto di `id:` (AVVA L.AVVA.ANL.LSN.0001/0002) finiva
    // nella tabella lessons con il PERCORSO del file come codice. `code` vale come `id` (la validazione prosegue e, se la
    // forma è sbagliata, lo dice); senza nessuno dei due vale il codice del nome del file, mai il percorso.
    if (fm.id === undefined && typeof fm.code === "string" && fm.code.trim()) { fm.id = fm.code.trim(); delete fm.code; }
    const lessonCode = fm.id ?? basename(p.file).replace(/\.md$/, "");
    // Riferimento di sessione non canonico (sid, sid con commento) ma riconosciuto: si normalizza nel codice SES della
    // sessione trovata e lo si traccia in validation.warnings; la validazione prosegue (il difetto è del produttore).
    const warnings = [];
    let sessionRef = fm.session;
    if (ctx.sid && ctx.session_code && fm.session !== ctx.session_code) {
      warnings.push(`session: «${fm.session}» normalizzata in ${ctx.session_code} (sessione ${ctx.sid}): la lezione non citava il codice SES`);
      sessionRef = ctx.session_code;
    } else if (ctx.sid && ctx.normalized_from) {
      warnings.push(`session: «${fm.session}» normalizzata in ${ctx.ref}: la lezione non citava il solo riferimento di sessione`);
      sessionRef = ctx.ref;
    }
    if (sessionRef !== fm.session) p.lesson.frontmatter = { ...fm, session: sessionRef };
    const r = validateLesson(p.lesson, { kbExists, sessionSurprises: lessonSurpriseCount(ctx, fm, `${YAML.stringify(fm)}\n${p.lesson.body ?? ""}`), hypotheses: ctx.hypotheses ?? null, sessionError: ctx.error ?? null,
      validatedLessons: validated, hasEffects });
    const own = parseCode(fm.id ?? "");
    let decCode = null;
    if (own) {
      decCode = writeDecision(db, { customer: own.customer, scope: own.scope, root, result: r.dt.result, agent: by, session: sessionRef ?? null,
        subject: fm.id, at, context: { effects: false } });
    }
    const newFm = { ...fm, session: sessionRef, status: r.status, validation: { table: "DT-004", decision: decCode, reason: r.reason, reasons: r.reasons.map((x) => `${x.code}: ${x.detail}`), ...(warnings.length ? { warnings } : {}), by, at } };
    if (r.merged_into) newFm.merged_into = r.merged_into;
    db.transaction(() => {
      db.prepare(`insert into lessons(code,agent,session,scope,status,payload,validated_by) values (?,?,?,?,?,?,?)
        on conflict(code) do update set status=excluded.status, payload=excluded.payload, validated_by=excluded.validated_by`)
        .run(lessonCode, fm.agent ?? null, sessionRef ?? null, fm.scope ?? null, r.status, JSON.stringify(newFm), by);
      if (r.status === "validated") {
        for (const e of fm.expected_outcomes ?? []) declareExpected(db, { dec: e.decision, expect: e.expect, lesson: fm.id, session: sessionRef ?? null, release, at });
        validated.push({ ...p.lesson, frontmatter: newFm });
      }
      if (r.status === "merged") {
        const target = parsed.find((x) => x.lesson.frontmatter?.id === r.merged_into);
        if (target) {
          target.lesson.frontmatter.confirmations = (target.lesson.frontmatter.confirmations ?? 0) + 1;
          writeFileSync(target.file, serializeLesson(target.lesson.frontmatter, target.lesson.body));
        }
      }
      writeFileSync(p.file, serializeLesson(newFm, p.lesson.body));
    })();
    return { code: lessonCode, status: r.status, reason: r.reason, inert: r.inert, merged_into: r.merged_into, decision: decCode, ...(warnings.length ? { warnings } : {}) };
  };
  for (const p of parsed) {
    try {
      const r = validateOne(p);
      if (r) results.push(r);
    } catch (e) {
      results.push({ code: p.lesson.frontmatter?.id ?? basename(p.file).replace(/\.md$/, ""), status: "error", error: `validazione non riuscita: ${errLine(e)}` });
    }
  }
  kbExists.close?.();
  return results;
}

export const HELP = `uso: learn validate [--session SES…] [--root <cartella del cliente> | --customer <C>] --db <knowledge.db> [--json] [--help]

Valida le lezioni 'proposed' di <root>/lessons/ con DT-004 (§21.2): forma, §7, esiti attesi, confini,
fondatezza (sorprese e ipotesi rifiutate della sessione: <root>/.sessions/<sid>/ il cui session.json ha
session_id o session_code uguale alla sessione della lezione; non trovata o illeggibile → rejected), portabilità,
novità, azionabilità. Aggiorna lo stato nel frontmatter e nel DB, scrive la DEC di DT-004 e, per le
validate, registra gli esiti attesi (learn outcomes li verificherà). Una lezione illeggibile o in errore non ferma le
altre: è nei risultati con status error (ok:false, partial:true, exit 2).

Exit code: 0 ok · 1 errore utente (argomenti, DB assente) · 2 errore di sistema o lotto parziale.`;

export function run(argv) {
  const { opts } = parseArgs(argv);
  const asJson = !!opts.json;
  if (opts.help) { console.log(HELP); return 0; }
  opts.root = rootFromDb(opts);
  if (!opts.root || !opts.db) return fail(asJson, 1, "richiesti --db e --root (default: customers/<C> se --db è customers/<C>/knowledge.db e --customer <C>)");
  let db;
  try { db = openDb(opts.db, { createIfMissing: false }); } catch (e) { return fail(asJson, 1, String(e.message ?? e)); }
  try {
    const results = validateLessons(db, opts.root, { session: opts.session });
    const errors = results.filter((r) => r.status === "error");
    for (const e of errors) console.error(`learn validate: ${e.code}: ${e.error}`);
    console.log(JSON.stringify(asJson ? { ok: !errors.length, ...(errors.length ? { partial: true } : {}), results } : results));
    return errors.length ? 2 : 0;
  } catch (e) { return fail(asJson, 2, `errore di sistema: ${e.message ?? e}`); } finally { db.close(); }
}

if (isMain(import.meta.url)) process.exit(run(process.argv.slice(2)));
