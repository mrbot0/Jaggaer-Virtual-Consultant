// Cache su disco della lettura di una cartella di file YAML (ciclo 2 di bug fixing, 10/12/2026). Misurato su una copia di
// AVVA (scope ADM, 9860 SEL): atlas-build ~70 min, ~91% nella lettura e nel parsing YAML di ogni SEL a ogni esecuzione.
// Ogni file si proietta una volta (`project(testo, nome)`) e la proiezione si conserva in <workspace>/.jvc/cache/, con mtime
// e dimensione del file (stesso criterio di .jvc/integrity-cache.json): alle esecuzioni successive si rilegge solo ciò che
// è cambiato. La cache è un'ottimizzazione: illeggibile, di un'altra versione o non scrivibile ⇒ si legge dal disco.
//  - stat PRIMA della lettura: un file cambiato fra le due ha comunque un mtime più recente di quello conservato;
//  - un file che non si legge (EBUSY, sparito) non entra nella cache: si riprova alla prossima esecuzione;
//  - un file che si legge ma non si proietta (YAML rotto) si conserva come null: stesso contenuto, stesso esito.
import { readdirSync, statSync, readFileSync, mkdirSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { createHash } from "node:crypto";
import { writeFileAtomic } from "../../hooks/lib/fsx.mjs";

const VERSION = 1;

// → [{ file, value }] nell'ordine di readdirSync (solo *.yaml), value = proiezione | null
//
// trustMs (10/12/2026, punto 9 del piano velocità/stabilità): lettura incrementale. Su Windows lo stat di ogni file costa
// 0,3–0,9 ms (filtri del file system): sui 9860 SEL di AVVA ADM 3–9 s a ogni lettura di pagina di observe-append, anche
// con la cache. Con trustMs > 0, se dall'ultima verifica completa (meno di trustMs fa) la cartella ha gli stessi file
// (stessi nomi da readdir) e lo stesso mtime (cambia a ogni creazione, cancellazione e rinomina, quindi anche a ogni
// sostituzione atomica), le voci si prendono dalla cache senza uno stat per file. Ogni altra situazione ⇒ verifica
// completa come prima (stat di ogni file), che registra mtime della cartella e ora della verifica.
// Unico caso non visto subito: un file riscritto sul posto (stesso nome, senza rinomina) da fuori dal plugin; si vede alla
// verifica successiva, al più dopo trustMs. Gli script del plugin che riscrivono un item sul posto (lifecycle: facets.F12,
// superseded_by, promoted_to) non toccano i campi proiettati dall'Atlas. trustMs = 0 (predefinito) ⇒ sempre la verifica
// completa: chi scrive (atlas-build) resta esatto.
export function readYamlDirCached(ws, dir, kind, project, { trustMs = 0, now = Date.now() } = {}) {
  let dirMtime = null;
  if (trustMs > 0) { try { dirMtime = statSync(dir).mtimeMs; } catch { return []; } }   // prima di readdir
  let files;
  try { files = readdirSync(dir).filter((f) => f.endsWith(".yaml")); } catch { return []; }
  const rel = relative(ws, dir).replace(/\\/g, "/");
  const cacheFile = join(ws, ".jvc", "cache", `${kind}-${createHash("sha256").update(rel).digest("hex").slice(0, 16)}.json`);
  let old = {};
  let meta = {};
  try {
    const c = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (c?.v === VERSION && c.kind === kind && c.dir === rel && c.files && typeof c.files === "object") { old = c.files; meta = c; }
  } catch { /* nessuna cache */ }
  if (trustMs > 0 && dirMtime !== null && meta.dm === dirMtime && Number.isFinite(meta.vt) && now >= meta.vt && now - meta.vt < trustMs
    && files.length === Object.keys(old).length && files.every((f) => Object.hasOwn(old, f))) {
    return files.map((f) => ({ file: f, value: old[f].v }));
  }
  const next = {};
  const out = [];
  let changed = false;
  for (const f of files) {
    const p = join(dir, f);
    let st;
    try { st = statSync(p); } catch { changed = true; continue; }
    const hit = Object.hasOwn(old, f) ? old[f] : null;
    if (hit && hit.m === st.mtimeMs && hit.s === st.size) { next[f] = hit; out.push({ file: f, value: hit.v }); continue; }
    let text;
    try { text = readFileSync(p, "utf8"); } catch { changed = true; continue; }
    // passata per JSON anche alla prima lettura: stesso valore dalla cache e dal disco
    let v = null;
    try { v = JSON.parse(JSON.stringify(project(text, f) ?? null)); } catch { v = null; }
    next[f] = { m: st.mtimeMs, s: st.size, v };
    out.push({ file: f, value: v });
    changed = true;
  }
  if (!changed && Object.keys(old).length !== Object.keys(next).length) changed = true;   // file tolti
  if (trustMs > 0) changed = true;   // si registra la verifica completa (mtime della cartella, ora d'inizio)
  if (changed) {
    try {
      mkdirSync(dirname(cacheFile), { recursive: true });
      writeFileAtomic(cacheFile, JSON.stringify({ v: VERSION, kind, dir: rel, files: next, ...(trustMs > 0 ? { dm: dirMtime, vt: now } : {}) }));
    } catch { /* la cache è un'ottimizzazione */ }
  }
  return out;
}
