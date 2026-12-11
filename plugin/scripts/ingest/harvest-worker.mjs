// Worker della lettura dei file (perf-4, punto 7; pool.mjs, harvestAsync in harvest.mjs): per ogni compito legge un file
// con parseEntry (parser, allegati dei .msg, documento redatto in JSON) e restituisce il risultato serializzato.
// workerData: { redaction: { profile, names } | null, secrets: { VAR: valore } (variabili da segreto del processo
// principale, passate esplicitamente: la redazione di ogni worker maschera gli stessi valori), limits, fault? }
// fault (solo per i test): { crash, hang, oom } espressioni regolari sul percorso relativo del file
import { parentPort, workerData } from "node:worker_threads";
import { parseEntry } from "./harvest.mjs";
import { makeUnitRedactor } from "./redact.mjs";
import { getValidator } from "../lib/schemas.mjs";

const { redaction = null, secrets = {}, limits = null, fault = null } = workerData ?? {};
const redactor = redaction ? makeUnitRedactor({ profile: redaction.profile, names: redaction.names ?? [], env: secrets }) : null;
const faultRe = fault ? Object.fromEntries(Object.entries(fault).map(([k, v]) => [k, new RegExp(v)])) : null;

// il validatore del documento normalizzato (Ajv e schemi, caricati a richiesta: ~0,5-1 s, di più a macchina carica) si
// prepara qui, non nel primo file: il tempo massimo di un file misura la sua lettura, non l'avvio del worker
try { getValidator("parsed-doc.schema.json"); } catch { /* lo stesso errore emergerà, tracciato, nel file */ }

parentPort.postMessage({ ready: true });   // moduli e validatore pronti: da qui il pool conta il tempo del compito

parentPort.on("message", ({ id, task }) => {
  try {
    if (faultRe?.crash?.test(task.rel)) process.exit(7);
    if (faultRe?.hang?.test(task.rel)) for (;;) { /* compito che non finisce: lo ferma il tempo massimo del pool */ }
    if (faultRe?.oom?.test(task.rel)) { const hog = []; for (;;) hog.push(new Array(1 << 20).fill(hog.length)); }
    const buf = Buffer.from(task.buf.buffer, task.buf.byteOffset, task.buf.byteLength);
    const result = parseEntry({ file: task.file, rel: task.rel, id: task.id, buf, limits, redactor });
    parentPort.postMessage({ id, result, finishedAt: Date.now() });
  } catch (e) {
    parentPort.postMessage({ id, error: `${e?.name ?? "Error"}: ${e?.message ?? e}`, finishedAt: Date.now() });
  }
});
