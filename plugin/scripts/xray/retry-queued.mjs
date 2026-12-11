// xray retry-queued (ADR-22, §47 E2): ripete le voci pendenti della coda offline del cliente (customers/<C>/queue/)
// con l'AlmAdapter della factory. Le voci inviate passano a sent (con la chiave ottenuta), quelle con un errore non di
// rete a failed (da guardare: non si ripetono da sole), quelle con un invio iniziato senza esito registrato a uncertain
// (da verificare nell'ALM: mai reinviate da sole); nessuna voce si cancella. --status: solo lo stato della coda.
// --requeue <id>: rimette pending una voce uncertain o failed, dopo averla verificata nell'ALM (non c'è: si reinvia).
// --mark-sent <id> --key <KEY> --by <chi> (11/12/2026, punto aperto 1): segna inviata una voce uncertain dopo averla
// verificata nell'ALM (c'è: il Defect o l'import esiste con quella chiave), registrando chi e quando; nessun invio.
//
// CLI: node scripts/xray/retry-queued.mjs [--status | --requeue <id> | --mark-sent <id> --key <KEY> --by <chi>]
//        [--customer C] [--workspace <dir>] [--json]
// Exit: 0 ok (anche se qualcosa resta in coda: la rete è ancora giù) · 1 argomenti o configurazione (anche --mark-sent
//       senza --key/--by o su una voce non uncertain) · 2 errore di sistema, o giro parziale (voci illeggibili, stato non
//       registrato; --mark-sent con il registro dell'import non scritto: ok:false, partial:true) · 3 almeno una voce
//       fallita o uncertain, o autenticazione rifiutata (le voci restano pending).
import { parseArgs } from "../lib/args.mjs";
import { isMain } from "../lib/is-main.mjs";
import { XrayError, xrayContext, recordCreated, audit, failWith } from "./common.mjs";

const HELP = `uso: node scripts/xray/retry-queued.mjs [--status | --requeue <id> | --mark-sent <id> --key <KEY> --by <chi>]
       [--customer C] [--workspace <dir>] [--json] [--help]

Ripete le pubblicazioni e i Defect rimasti in coda offline (Jira/Xray irraggiungibili). --status: solo lo stato.
Una voce uncertain (invio iniziato senza esito registrato) non si reinvia da sola: verificala nell'ALM, poi
--requeue <id>: non c'è ⇒ la rimette in coda (anche una voce failed);
--mark-sent <id> --key <KEY> --by <chi>: c'è ⇒ la segna inviata con la chiave verificata, registrando chi e quando
(nessun invio, nessuna cancellazione; per un import la chiave è quella dell'esecuzione, poi verify --run).

Exit code: 0 ok (anche con voci ancora in coda) · 1 argomenti o configurazione · 2 errore di sistema o giro parziale
(voci illeggibili, stato non registrato) · 3 voci fallite o uncertain, o autenticazione rifiutata.`;

export async function run(argv, env = process.env) {
  const { opts } = parseArgs(argv, { flags: ["status"] });
  const asJson = !!opts.json;
  if (opts.help) { console.log(HELP); return 0; }
  // 11/12/2026 (punto aperto 1): un'azione sulla voce senza valore (--requeue o --mark-sent in fondo alla riga) è un errore
  // d'uso, mai un giro di invio (prima: --requeue senza id ripeteva le voci pendenti)
  const requeue = Object.hasOwn(opts, "requeue");
  const markSent = Object.hasOwn(opts, "mark-sent");
  if ([!!opts.status, requeue, markSent].filter(Boolean).length > 1) return failWith(asJson, new XrayError(1, "--status, --requeue e --mark-sent si escludono a vicenda"));
  if (requeue && typeof opts.requeue !== "string") return failWith(asJson, new XrayError(1, "--requeue <id>: manca l'id della voce"));
  if (markSent) {
    if (typeof opts["mark-sent"] !== "string") return failWith(asJson, new XrayError(1, "--mark-sent <id>: manca l'id della voce"));
    if (typeof opts.key !== "string") return failWith(asJson, new XrayError(1, "--mark-sent richiede --key <KEY>: la chiave verificata nell'ALM"));
    if (typeof opts.by !== "string") return failWith(asJson, new XrayError(1, "--mark-sent richiede --by <chi>: chi ha verificato nell'ALM"));
  }
  try {
    const c = await xrayContext(opts, env);
    if (opts.status) {
      const s = c.queue.status();
      if (s.unreadable?.length) for (const u of s.unreadable) console.error(`retry-queued: voce di coda illeggibile ${u.file}: ${u.error}`);
      console.log(asJson ? JSON.stringify({ ok: !s.unreadable?.length, ...s }) : `coda ${c.customer}: ${s.pending} pendenti · ${s.failed} fallite${s.uncertain ? ` · ${s.uncertain} da verificare` : ""} · ${s.sent} inviate${s.unreadable?.length ? ` · ${s.unreadable.length} illeggibili` : ""}`);
      return s.unreadable?.length ? 2 : 0;
    }
    if (requeue) {
      const r = c.queue.requeue(String(opts.requeue));
      await audit(c.ws, env, c.customer, { action: "xray-retry-queued-requeue", id: r.id }, "xray-retry-queued");
      console.log(asJson ? JSON.stringify({ ok: true, ...r }) : `${r.id}: di nuovo in coda`);
      return 0;
    }
    if (markSent) {
      const r = c.queue.markSent(opts["mark-sent"], { key: opts.key, by: opts.by });
      await audit(c.ws, env, c.customer, { action: "xray-retry-queued-mark-sent", id: r.id, op: r.op, key: r.key, by: r.marked_sent.by }, "xray-retry-queued");
      for (const w of r.warnings ?? []) console.error(`retry-queued: ${r.id}: ${w}`);
      const ok = !r.warnings;
      console.log(asJson ? JSON.stringify({ ok, ...(ok ? {} : { partial: true }), ...r }) : `${r.id}: segnata inviata (${r.key}), verificata da ${r.marked_sent.by}${ok ? "" : ` — ${r.warnings.join("; ")}`}`);
      return ok ? 0 : 2;
    }
    const r = await c.queue.retryQueued(c.adapter);
    // WP09c giro 1 (I1): in session.alm.created solo ciò che il plugin ha CREATO ora, mai chiavi lette dalla coda
    for (const s of r.sent.filter((x) => x.created)) await recordCreated(c.ws, env, s.key, s.op === "defect" ? "defect" : "execution", "xray-retry-queued");
    if (r.sent.length || r.failed.length || r.uncertain.length || r.unrecorded.length) await audit(c.ws, env, c.customer, { action: "xray-retry-queued", sent: r.sent, failed: r.failed.map((f) => f.id), uncertain: r.uncertain.map((f) => f.id), unrecorded: r.unrecorded, still_queued: r.still_queued.length }, "xray-retry-queued");
    // perf-2: ogni problema anche su stderr (regola dell'utente: si prosegue, ma l'errore si traccia)
    for (const u of r.unreadable) console.error(`retry-queued: voce di coda illeggibile ${u.file}: ${u.error}`);
    for (const u of r.unrecorded) console.error(`retry-queued: ${u.id} inviata (${u.key}) ma ${u.error}`);
    for (const s of r.save_errors) console.error(`retry-queued: ${s.id}: ${s.error}`);
    for (const s of r.sent.filter((x) => x.warnings)) for (const w of s.warnings) console.error(`retry-queued: ${s.id}: ${w}`);
    if (r.auth_error) console.error(`retry-queued: autenticazione rifiutata, voci lasciate in coda: ${r.auth_error}`);
    const systemic = r.unreadable.length > 0 || r.unrecorded.length > 0 || r.save_errors.length > 0;
    const toLook = r.failed.length > 0 || r.uncertain.length > 0 || !!r.auth_error;
    const ok = !systemic && !toLook;
    console.log(asJson ? JSON.stringify({ ok, ...(ok ? {} : { partial: true }), ...r })
      : `inviate ${r.sent.length} · ancora in coda ${r.still_queued.length} · fallite ${r.failed.length}${r.uncertain.length ? ` · da verificare ${r.uncertain.length}` : ""}${r.unreadable.length ? ` · illeggibili ${r.unreadable.length}` : ""}${r.failed.length ? ` (${r.failed.map((f) => `${f.id}: ${f.error}`).join("; ")})` : ""}`);
    return systemic ? 2 : toLook ? 3 : 0;
  } catch (err) { return failWith(asJson, err); }
}

// exitCode, non process.exit: su Windows (Node 24) process.exit dopo più fetch termina il processo con 0xC0000409
if (isMain(import.meta.url)) run(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e); process.exitCode = 2; });
