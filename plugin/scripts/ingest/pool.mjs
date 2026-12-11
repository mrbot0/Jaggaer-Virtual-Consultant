// Pool di worker_threads per l'ingestione (perf-4, punto 7): esegue compiti indipendenti (la lettura di un file) in N
// worker, con un tempo massimo per compito e la sostituzione del worker che cade. Nessuna dipendenza.
//
//   createPool({ url, size, workerData?, heapMb?, timeoutMs?, depth = 2 }) → { run(task) → Promise, close() → Promise }
//     run: il risultato del worker, oppure il rifiuto con WorkerFailure { kind: crash|oom|timeout|error } per QUEL compito
//     (il worker che cade o va oltre il tempo è fermato e sostituito; i compiti che aveva in coda passano a un altro);
//     depth: compiti affidati a ogni worker prima della risposta (2: il worker non resta fermo mentre il thread principale
//     elabora un documento); il tempo di un compito parte quando il worker lo comincia (fine del precedente), non
//     all'invio. heapMb: tetto dell'heap di ogni worker (resourceLimits.maxOldGenerationSizeMb): oltre, il worker cade
//     con ERR_WORKER_OUT_OF_MEMORY e il compito diventa un rifiuto oom invece di far cadere l'intero processo.
//   Protocollo del worker: all'avvio { ready: true } quando moduli e stato iniziale sono pronti (il tempo del primo compito
//   parte da lì: ciò che si carica a richiesta va preparato prima); poi riceve { id, task }, risponde { id, result } o
//   { id, error }, con finishedAt (Date.now()).
import { Worker } from "node:worker_threads";

export class WorkerFailure extends Error {
  constructor(kind, message) { super(message); this.name = "WorkerFailure"; this.kind = kind; }
}

export function createPool({ url, size, workerData = null, heapMb = null, timeoutMs = null, depth = 2 }) {
  const live = new Set();
  const queue = [];   // { id, task, resolve, reject }, in ordine di arrivo
  let seq = 0, closed = false;
  const spawn = () => {
    const w = new Worker(url, { workerData, ...(heapMb ? { resourceLimits: { maxOldGenerationSizeMb: heapMb } } : {}) });
    const st = { w, inflight: [], dead: false, timedOut: false, error: null, readyAt: 0 };
    w.on("message", (m) => {
      // il worker è pronto (moduli caricati): il tempo del primo compito parte da qui, non dall'invio
      if (m?.ready) { st.readyAt = Date.now(); if (st.inflight[0]) st.inflight[0].startedAt = Math.max(st.inflight[0].startedAt ?? 0, st.readyAt); return; }
      const k = st.inflight.findIndex((x) => x.id === m.id);
      if (k < 0) return;
      const [job] = st.inflight.splice(k, 1);
      if (st.inflight.length) st.inflight[0].startedAt = Math.max(st.inflight[0].sentAt, Number(m.finishedAt) || Date.now());
      if (m.error !== undefined) job.reject(new WorkerFailure("error", String(m.error)));
      else job.resolve(m.result);
      pump();
    });
    w.on("error", (e) => { st.error = e; });
    w.on("exit", (code) => down(st, code));
    live.add(st);
    return st;
  };
  // worker finito (caduto, fermato per il tempo, memoria esaurita): il compito in corso è rifiutato, gli altri tornano in
  // testa alla coda nell'ordine in cui erano, al loro posto un worker nuovo
  const down = (st, code) => {
    if (st.dead) return;
    st.dead = true;
    live.delete(st);
    const [cur, ...rest] = st.inflight;
    st.inflight = [];
    if (cur) {
      const oom = st.error?.code === "ERR_WORKER_OUT_OF_MEMORY";
      const kind = st.timedOut ? "timeout" : oom ? "oom" : "crash";
      const msg = st.timedOut ? `oltre il tempo massimo di ${fmtS(timeoutMs)}` : oom ? `memoria esaurita (heap del worker oltre ${heapMb ?? "il limite"} MB)`
        : `worker terminato (${st.error ? `${st.error.name ?? "Error"}: ${st.error.message ?? st.error}` : `codice ${code}`})`;
      cur.reject(new WorkerFailure(kind, msg));
    }
    queue.unshift(...rest.map(({ id, task, resolve, reject }) => ({ id, task, resolve, reject })));
    if (!closed) spawn();
    pump();
  };
  const pump = () => {
    if (closed) return;
    while (queue.length) {
      let best = null;
      for (const st of live) if (!st.dead && st.inflight.length < depth && (!best || st.inflight.length < best.inflight.length)) best = st;
      if (!best) return;
      const job = queue.shift();
      job.sentAt = Date.now();
      if (!best.inflight.length) job.startedAt = job.sentAt;
      best.inflight.push(job);
      best.w.postMessage({ id: job.id, task: job.task });
    }
  };
  for (let i = 0; i < Math.max(1, size); i++) spawn();
  // controllo del tempo: gira quando il thread principale è libero (il compito in testa di ogni worker già pronto). Un
  // compito oltre il tempo si ricontrolla dopo i messaggi in attesa (setImmediate): se il thread principale era occupato,
  // la risposta del worker può essere già arrivata e non va scambiata per un compito fermo
  const over = (st, head) => !st.dead && !st.timedOut && st.readyAt && st.inflight[0] === head && head.startedAt && Date.now() - head.startedAt > timeoutMs;
  const timer = timeoutMs ? setInterval(() => {
    for (const st of live) {
      const head = st.inflight[0];
      if (head && over(st, head)) setImmediate(() => { if (over(st, head)) { st.timedOut = true; st.w.terminate(); } });
    }
  }, Math.max(50, Math.min(1000, Math.floor(timeoutMs / 4)))) : null;
  timer?.unref?.();
  return {
    run(task) {
      if (closed) return Promise.reject(new Error("pool chiuso"));
      return new Promise((resolve, reject) => { queue.push({ id: ++seq, task, resolve, reject }); pump(); });
    },
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      const all = [...live];
      live.clear();
      for (const st of all) st.dead = true;
      await Promise.all(all.map((st) => st.w.terminate().catch(() => {})));
    },
  };
}

const fmtS = (ms) => `${String(Math.round((ms / 1000) * 10) / 10).replace(".", ",")} s`;
