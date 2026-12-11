// Coda offline (§46.5, §47 E2, ADR-22): Jira/Xray giù non invalida un collaudo. Un errore di RETE in
// importResults / createDefect (o nella pubblicazione di un run) scrive il payload nel dossier
// (customers/<C>/runs/<RUN>/xray-payload.json, voce dello scope) e un indice customers/<C>/queue/<id>.json, e
// restituisce { queued: true, id }. retryQueued() ripete le voci pendenti; le voci non si cancellano mai: passano a
// status sent (con la chiave ottenuta), failed (errore non di rete: da guardare, non si ripete da sola) o uncertain
// (invio iniziato senza esito registrato: da verificare nell'ALM, mai reinviata da sola; requeue la rimette pending se
// nell'ALM non c'è, markSent la segna inviata con la chiave verificata se c'è).
// Nessun segreto nella coda: i messaggi d'errore sono già redatti dagli adattatori.
import { readFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { writeFileAtomic } from "../../hooks/lib/fsx.mjs";
import { AlmError, safeMessage, strictText, ISSUE_KEY } from "./adapter.mjs";
import { ownedExecution, customerSession } from "./factory.mjs";
import { materializeResults, materializeAttachments } from "./payload.mjs";

const RUN = /^RUN\.([A-Z0-9]{4})\.\d{8}\.\d{4}\.[A-Z0-9]{3}$/;
const ID = /^Q\.\d{14}\.[0-9a-f]{6}$/;
const stamp = (d) => d.toISOString().replace(/[-:T]/g, "").slice(0, 14);
const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const SENT_SUFFIX = ".sent.json";
const errText = (err) => String(err?.message ?? err).split("\n")[0].slice(0, 200);

export const payloadFile = (ws, customer, run) => join(ws, "customers", customer, "runs", run, "xray-payload.json");
export const publishedFile = (ws, customer, run) => join(ws, "customers", customer, "runs", run, "xray-published.json");

export function readPayload(ws, customer, run) { return readJson(payloadFile(ws, customer, run)); }
// Voce dello scope nel payload del run (le altre voci restano come sono).
export function writePayloadEntry(ws, customer, run, scope, entry) {
  const f = payloadFile(ws, customer, run);
  const cur = readJson(f) ?? { run, customer, executions: {} };
  cur.executions = { ...(cur.executions ?? {}), [scope]: entry };
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileAtomic(f, `${JSON.stringify(cur, null, 2)}\n`);
  return `runs/${run}/xray-payload.json`;
}
// WP09c giro 1 (I2): UNA Test Execution per run e scope — mappa condivisa da alm_create_execution e xray publish
// (runs/<RUN>/xray-executions.json, protetta: la scrivono solo gli script e il server del plugin).
export const executionsFile = (ws, customer, run) => join(ws, "customers", customer, "runs", run, "xray-executions.json");
export function readExecutions(ws, customer, run) { return readJson(executionsFile(ws, customer, run)) ?? { run, scopes: {} }; }
export const executionFor = (ws, customer, run, scope) => readExecutions(ws, customer, run).scopes?.[scope]?.key ?? null;
// giro 2 (Minor 1): provenienza — creata dal plugin, in quale sessione — per completare in una sessione successiva un
// import rimasto in coda (ADR-22)
export const sessionCodeOf = (ws, customer, env = process.env) => { try { const s = customerSession(ws, customer, env); return s ? s.session_code ?? s.session_id ?? null : null; } catch { return null; } };
export function recordExecution(ws, customer, run, scope, key, via, { session_code = null } = {}) {
  const cur = readExecutions(ws, customer, run);
  cur.scopes = { ...(cur.scopes ?? {}), [scope]: { key, via, created_at: new Date().toISOString(), created_by_plugin: true, session_code } };
  mkdirSync(join(executionsFile(ws, customer, run), ".."), { recursive: true });
  writeFileAtomic(executionsFile(ws, customer, run), `${JSON.stringify(cur, null, 2)}
`);
}
// I1: un'esecuzione esistente si usa solo se creata dal plugin: in questa sessione (session.alm.created), oppure — giro 2,
// Minor 1 — in una sessione precedente secondo la provenienza registrata nei file protetti (mappa run+scope con
// created_by_plugin, o voce di coda con provenance); senza sessione (CI) vale la mappa protetta.
export function recordedByPlugin(ws, customer, key, { run = null, scope = null, entry = null } = {}) {
  const K = String(key).toUpperCase();
  const m = run && scope && RUN.test(run) ? readExecutions(ws, customer, run).scopes?.[scope] : null;
  if (m && m.created_by_plugin === true && String(m.key).toUpperCase() === K) return true;
  return entry?.provenance?.created_by_plugin === true && String(entry.provenance.key ?? "").toUpperCase() === K;
}
export function assertOwned(ws, customer, key, env = process.env, where = {}) {
  if (!ownedExecution(ws, customer, key, env) && !recordedByPlugin(ws, customer, key, where)) throw new AlmError("refused", `esecuzione ${key} non creata dal plugin in questa sessione (session.alm.created): nessun import nei risultati altrui (§46.5)`);
  return key;
}

export function readPublished(ws, customer, run) { return readJson(publishedFile(ws, customer, run)) ?? { run, scopes: {} }; }
export function recordPublished(ws, customer, run, scope, rec) {
  const cur = readPublished(ws, customer, run);
  cur.scopes = { ...(cur.scopes ?? {}), [scope]: { ...(cur.scopes?.[scope] ?? {}), ...rec } };
  writeFileAtomic(publishedFile(ws, customer, run), `${JSON.stringify(cur, null, 2)}\n`);
}

export class OfflineQueue {
  constructor(ws, customer, { env = process.env } = {}) {
    if (!/^[A-Z0-9]{4}$/.test(String(customer ?? ""))) throw new AlmError("config", "coda offline senza cliente");
    this.ws = ws; this.customer = customer; this.env = env;
    this.dir = join(ws, "customers", customer, "queue");
  }
  checkRun(run) {
    const m = RUN.exec(String(run ?? ""));
    if (!m || m[1] !== this.customer) throw new AlmError("input", `run non valido per ${this.customer}: ${JSON.stringify(run)}`);
    return run;
  }
  file(id) { return join(this.dir, `${id}.json`); }
  save(entry) { mkdirSync(this.dir, { recursive: true }); writeFileAtomic(this.file(entry.id), `${JSON.stringify(entry, null, 2)}\n`); }

  // op: import { executionKey?, execution?, results } · defect { defect }. Con run+scope (import) il payload va nel dossier.
  enqueue({ op, run = null, scope = null, payload, error = null, provenance = null, now = new Date() }) {
    if (!["import", "defect"].includes(op)) throw new AlmError("input", `operazione di coda non ammessa: ${op}`);
    const id = `Q.${stamp(now)}.${randomBytes(3).toString("hex")}`;
    const entry = { id, op, customer: this.customer, run, scope, status: "pending", attempts: 0, created_at: now.toISOString(), last_error: error ? safeMessage(error, this.env) : null, ...(provenance ? { provenance } : {}) };
    // Defect: testo redatto (strict, valori delle variabili note) PRIMA di scriverlo su disco
    if (op === "defect" && payload?.defect) payload = { ...payload, defect: { ...payload.defect, summary: strictText(payload.defect.summary, this.env), description: strictText(payload.defect.description ?? "", this.env) } };
    if (op === "import" && run && scope) entry.payload_ref = { file: writePayloadEntry(this.ws, this.customer, this.checkRun(run), scope, payload), scope };
    else { if (run) this.checkRun(run); entry.payload = payload; }
    this.save(entry);
    return { queued: true, id, ...(entry.payload_ref ? { payload: entry.payload_ref.file } : {}) };
  }

  // 10/12/2026 (perf-2, fallimenti silenziosi): scan() → { entries, unreadable }. Prima list() scartava in silenzio le
  // voci illeggibili (JSON rotto, id non valido): sparivano dallo stato, dal retry e — peggio — una voce citata da un
  // Defect valeva come «sparita» e il Defect si ripubblicava. Ora sono riportate (file, errore) e restano sul disco.
  // Lo stato «inviata» registrato a lato (<id>.sent.json, quando la riscrittura della voce non è riuscita) vale come sent.
  scan() {
    if (!existsSync(this.dir)) return { entries: [], unreadable: [] };
    const names = readdirSync(this.dir);
    const sidecars = new Set(names.filter((f) => f.endsWith(SENT_SUFFIX)));
    const entries = [];
    const unreadable = [];
    for (const f of names.filter((x) => x.endsWith(".json") && ID.test(x.slice(0, -5))).sort()) {
      let e;
      try { e = JSON.parse(readFileSync(join(this.dir, f), "utf8")); } catch (err) { unreadable.push({ id: f.slice(0, -5), file: join(this.dir, f), error: errText(err) }); continue; }
      if (!e || typeof e !== "object" || !ID.test(String(e.id ?? "")) || e.id !== f.slice(0, -5)) { unreadable.push({ id: f.slice(0, -5), file: join(this.dir, f), error: "voce non valida (id assente o diverso dal nome del file)" }); continue; }
      if (e.status !== "sent" && sidecars.has(`${e.id}${SENT_SUFFIX}`)) {
        try {
          const s = JSON.parse(readFileSync(join(this.dir, `${e.id}${SENT_SUFFIX}`), "utf8"));
          if (s?.id === e.id && typeof s.key === "string") { Object.assign(e, { status: "sent", key: s.key, sent_at: s.sent_at ?? null, last_error: null, sent_recorded_via: "sidecar" }); delete e.in_flight_at; }
        } catch (err) { unreadable.push({ id: e.id, file: join(this.dir, `${e.id}${SENT_SUFFIX}`), error: errText(err) }); }
      }
      entries.push(e);
    }
    return { entries, unreadable };
  }
  list() { return this.scan().entries; }
  status() {
    const { entries: all, unreadable } = this.scan();
    const by = (s) => all.filter((e) => e.status === s);
    const uncertain = by("uncertain").length;
    return { customer: this.customer, pending: by("pending").length, sent: by("sent").length, failed: by("failed").length, ...(uncertain ? { uncertain } : {}),
      items: all.filter((e) => e.status !== "sent").map((e) => ({ id: e.id, op: e.op, run: e.run, scope: e.scope, status: e.status, attempts: e.attempts, created_at: e.created_at, last_error: e.last_error })),
      ...(unreadable.length ? { unreadable } : {}) };
  }
  // Stato «inviata» registrato a lato: un file NUOVO (la riscrittura della voce può fallire per un file bloccato, EPERM).
  saveSentSidecar(e) { writeFileAtomic(join(this.dir, `${e.id}${SENT_SUFFIX}`), `${JSON.stringify({ id: e.id, key: e.key, sent_at: e.sent_at }, null, 2)}\n`); }
  // Decisione umana su una voce uncertain (o failed) dopo la verifica nell'ALM: torna pending e il retry la invierà.
  requeue(id) {
    if (!ID.test(String(id ?? ""))) throw new AlmError("input", `voce di coda non valida: ${JSON.stringify(id)}`);
    const e = this.list().find((x) => x.id === id);
    if (!e) throw new AlmError("input", `voce ${id} assente o illeggibile`);
    if (!["uncertain", "failed"].includes(e.status)) throw new AlmError("input", `voce ${id} in stato ${e.status}: si rimettono in coda solo le voci uncertain o failed`);
    delete e.in_flight_at;
    Object.assign(e, { status: "pending", requeued_at: new Date().toISOString() });
    this.save(e);
    return { id, status: "pending" };
  }
  // 11/12/2026 (punto aperto 1, lasciato da perf-2): decisione umana su una voce uncertain DOPO la verifica nell'ALM, quando
  // il Defect o l'import ESISTE (rimetterla in coda aprirebbe un doppione). Diventa sent con la chiave verificata e in
  // marked_sent si registra chi (by, obbligatorio), quando, la sessione, lo stato e l'errore di prima: nessun invio,
  // nessuna cancellazione. Import: se l'esecuzione della voce è nota (payload o mappa del run) la chiave deve essere
  // quella; l'import segnato va in xray-published.json, così verify lo rilegge dall'ALM e la verifica manuale si
  // controlla. La chiave non diventa «creata dal plugin» (né session.alm.created né xray-executions.json): l'ha
  // dichiarata una persona. → { id, op, status, key, marked_sent, warnings? } (warnings: registro dell'import non scritto)
  markSent(id, { key, by, now = new Date() } = {}) {
    if (!ID.test(String(id ?? ""))) throw new AlmError("input", `voce di coda non valida: ${JSON.stringify(id)}`);
    const K = String(key ?? "").trim().toUpperCase();
    if (!ISSUE_KEY.test(K)) throw new AlmError("input", `chiave non valida: ${JSON.stringify(key ?? null)} — la chiave del Defect o della Test Execution verificata nell'ALM (PROGETTO-123)`);
    const who = String(by ?? "").replace(/\s+/g, " ").trim();
    if (!who || who.length > 80 || /[\u0000-\u001f\u007f]/.test(who)) throw new AlmError("input", "chi ha verificato nell'ALM mancante o non valido (--by <chi>, al più 80 caratteri)");
    const e = this.list().find((x) => x.id === id);
    if (!e) throw new AlmError("input", `voce ${id} assente o illeggibile`);
    if (e.status !== "uncertain") {
      const hint = e.status === "pending" ? (e.in_flight_at ? ": esegui prima retry-queued (la passa a uncertain senza reinviarla)" : ": la invia retry-queued")
        : e.status === "failed" ? ": l'ALM l'ha rifiutata; dopo la verifica si rimette in coda con --requeue" : "";
      throw new AlmError("input", `voce ${id} in stato ${e.status}: si segnano come inviate solo le voci uncertain (esito ignoto)${hint}`);
    }
    let expected = null;
    if (e.op === "import") {
      let p = null;
      try { p = this.payloadOf(e); } catch { /* payload non leggibile: resta la mappa delle esecuzioni */ }
      expected = p?.execution_key ?? p?.executionKey ?? (e.run && e.scope ? executionFor(this.ws, this.customer, this.checkRun(e.run), e.scope) : null);
      if (expected && String(expected).toUpperCase() !== K) throw new AlmError("input", `la voce ${id} importa nell'esecuzione ${expected}, non in ${K}: verifica la chiave nell'ALM`);
    }
    const at = now.toISOString();
    const marked = { by: who, at, session: sessionCodeOf(this.ws, this.customer, this.env), previous_status: e.status, previous_error: e.last_error ?? null, in_flight_at: e.in_flight_at ?? null };
    const sentAt = e.in_flight_at ?? null;
    delete e.in_flight_at;
    Object.assign(e, { status: "sent", key: K, sent_at: sentAt, last_error: null, marked_sent: marked });
    this.save(e);
    const warnings = [];
    if (e.op === "import" && e.run && e.scope) {
      try { recordPublished(this.ws, this.customer, e.run, e.scope, { execution_key: K, imported_at: sentAt ?? at, via: id, marked_sent: { by: who, at } }); } catch (err) { warnings.push(`xray-published.json non aggiornato (${K}): ${errText(err)} — verify non vedrà questo scope`); }
    }
    return { id, op: e.op, status: "sent", key: K, marked_sent: marked, ...(warnings.length ? { warnings } : {}) };
  }
  payloadOf(entry) {
    if (!entry.payload_ref) return entry.payload;
    const doc = readPayload(this.ws, this.customer, this.checkRun(entry.run));
    const p = doc?.executions?.[entry.payload_ref.scope];
    if (!p) throw new AlmError("input", `payload assente nel dossier: ${entry.payload_ref.file} (${entry.payload_ref.scope})`);
    return p;
  }

  // Esegue una voce; → { key, report, created }. Gli errori propagano (il chiamante decide pending/failed).
  // WP09c giro 1 (I1): chiave esistente solo se creata dal plugin in questa sessione; evidenze solo per file del dossier
  // (profilo strict verificato: niente base64 in linea); created = la chiave è nata ORA (solo allora si registra).
  async send(adapter, entry) {
    const p = this.payloadOf(entry);
    if (entry.op === "import") {
      const results = await materializeResults(this.ws, this.customer, p.results, { allowInline: false });
      let key = p.execution_key ?? p.executionKey ?? (entry.run && entry.scope ? executionFor(this.ws, this.customer, this.checkRun(entry.run), entry.scope) : null);
      let created = false;
      // perf-2: dopo un'azione riuscita nell'ALM, un file locale non scritto è un avviso (warnings), non un errore che
      // farebbe passare la voce a failed perdendo la chiave appena ottenuta
      const warnings = [];
      if (key) assertOwned(this.ws, this.customer, key, this.env, { run: entry.run, scope: entry.scope, entry });
      else {
        key = (await adapter.createExecution(p.execution)).key;
        created = true;
        if (entry.run && entry.scope) {
          try { recordExecution(this.ws, this.customer, entry.run, entry.scope, key, entry.id, { session_code: sessionCodeOf(this.ws, this.customer, this.env) }); } catch (err) { warnings.push(`xray-executions.json non aggiornato (${key}): ${errText(err)}`); }
        }
      }
      const report = await adapter.importResults(key, results);
      if (entry.run && entry.scope) {
        try { recordPublished(this.ws, this.customer, entry.run, entry.scope, { execution_key: key, imported_at: new Date().toISOString(), tests: report.tests, evidence: report.evidence, via: entry.id }); } catch (err) { warnings.push(`xray-published.json non aggiornato (${key}): ${errText(err)}`); }
      }
      return { key, report, created, ...(warnings.length ? { warnings } : {}) };
    }
    const d = { ...p.defect, attachments: await materializeAttachments(this.ws, this.customer, p.defect?.attachments ?? [], { allowInline: false }) };
    const r = await adapter.createDefect(d);
    return { key: r.key, report: null, created: true };
  }

  // 10/12/2026 (perf-2, fallimenti silenziosi):
  //  - autenticazione UNA volta prima del giro: se fallisce (credenziali, host rifiutato, configurazione) le voci restano
  //    pending con l'errore e auth_error lo riporta (prima: ogni voce riprovava, falliva e passava a failed, definitiva);
  //    un errore d'autenticazione a metà giro (token scaduto) lascia pending quella voce e le successive;
  //  - marcatore «in volo» salvato PRIMA dell'invio (se non si salva, la voce non parte); dopo l'invio riuscito lo stato
  //    sent si registra nella voce o, se non si riesce, in un file a lato; se nemmeno quello riesce la voce resta «in
  //    volo» (unrecorded) e il giro successivo la passa a uncertain senza reinviarla (prima: eccezione, giro interrotto e
  //    voce pending ⇒ il retry successivo apriva un secondo Defect);
  //  - voci illeggibili riportate in unreadable (prima: sparite).
  async retryQueued(adapter, { now = () => new Date() } = {}) {
    const out = { sent: [], still_queued: [], failed: [], uncertain: [], unreadable: [], unrecorded: [], save_errors: [], auth_error: null };
    const { entries, unreadable } = this.scan();
    out.unreadable = unreadable;
    const msgOf = (err) => safeMessage(err?.message ?? err, this.env);
    const isAuth = (err) => err instanceof AlmError && !err.network && err.code === "auth";
    const trySave = (e) => { try { this.save(e); return true; } catch (err) { out.save_errors.push({ id: e.id, error: errText(err) }); return false; } };
    const pending = entries.filter((x) => x.status === "pending");
    if (!pending.length) return out;
    try { await adapter.authenticate(); } catch (err) {
      const msg = msgOf(err);
      if (!(err instanceof AlmError && err.network)) out.auth_error = msg;
      for (const e of pending) {
        Object.assign(e, { attempts: (e.attempts ?? 0) + 1, last_attempt_at: now().toISOString(), last_error: msg });
        trySave(e);
        out.still_queued.push({ id: e.id, op: e.op, error: msg });
      }
      return out;
    }
    for (let i = 0; i < pending.length; i++) {
      const e = pending[i];
      if (e.in_flight_at) {
        const msg = `esito ignoto: invio iniziato il ${e.in_flight_at} senza esito registrato — verificare nell'ALM se ${e.op === "defect" ? "il Defect" : "l'import"} esiste; se sì, retry-queued --mark-sent ${e.id} --key <chiave> --by <chi ha verificato>; se no, retry-queued --requeue ${e.id}`;
        Object.assign(e, { status: "uncertain", last_error: msg });
        trySave(e);
        out.uncertain.push({ id: e.id, op: e.op, error: msg });
        continue;
      }
      Object.assign(e, { attempts: (e.attempts ?? 0) + 1, last_attempt_at: now().toISOString(), in_flight_at: now().toISOString() });
      try { this.save(e); } catch (err) {
        out.save_errors.push({ id: e.id, error: errText(err) });
        out.still_queued.push({ id: e.id, op: e.op, error: `stato della voce non salvabile (${errText(err)}): invio rimandato, nessun rischio di doppioni` });
        continue;
      }
      let r;
      try { r = await this.send(adapter, e); } catch (err) {
        const msg = msgOf(err);
        delete e.in_flight_at;
        e.last_error = msg;
        if (err instanceof AlmError && err.network) out.still_queued.push({ id: e.id, op: e.op, error: msg });
        else if (isAuth(err)) {
          out.auth_error = msg;
          out.still_queued.push({ id: e.id, op: e.op, error: msg });
          trySave(e);
          for (const rest of pending.slice(i + 1)) out.still_queued.push({ id: rest.id, op: rest.op, error: `non tentata: autenticazione rifiutata (${msg})` });
          break;
        } else { e.status = "failed"; out.failed.push({ id: e.id, op: e.op, error: msg }); }
        trySave(e);
        continue;
      }
      delete e.in_flight_at;
      Object.assign(e, { status: "sent", key: r.key, sent_at: now().toISOString(), last_error: null });
      out.sent.push({ id: e.id, op: e.op, key: r.key, created: r.created, ...(r.warnings ? { warnings: r.warnings } : {}) });
      let saved = false;
      let lastErr = null;
      for (let k = 0; k < 2 && !saved; k++) { try { this.save(e); saved = true; } catch (err) { lastErr = err; } }
      if (!saved) {
        try { this.saveSentSidecar(e); out.save_errors.push({ id: e.id, error: `voce non riscritta (${errText(lastErr)}): stato sent registrato in ${e.id}${SENT_SUFFIX}` }); }
        catch (err) { out.unrecorded.push({ id: e.id, op: e.op, key: r.key, error: `stato sent non registrato (${errText(lastErr)}; file a lato: ${errText(err)}): la voce non si reinvierà da sola (uncertain al prossimo giro)` }); }
      }
    }
    return out;
  }
}

// Chiamata con coda: errore di rete e coda abilitata ⇒ { queued: true, id }; altrimenti il risultato o l'errore.
export async function withQueue(config, queue, fn, spec) {
  try { return await fn(); } catch (err) {
    if (err instanceof AlmError && err.network && config?.offline_queue !== false && queue) return queue.enqueue({ ...spec, error: err.message });
    throw err;
  }
}
