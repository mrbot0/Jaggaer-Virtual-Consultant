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
export function readYamlDirCached(ws, dir, kind, project) {
  let files;
  try { files = readdirSync(dir).filter((f) => f.endsWith(".yaml")); } catch { return []; }
  const rel = relative(ws, dir).replace(/\\/g, "/");
  const cacheFile = join(ws, ".jvc", "cache", `${kind}-${createHash("sha256").update(rel).digest("hex").slice(0, 16)}.json`);
  let old = {};
  try {
    const c = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (c?.v === VERSION && c.kind === kind && c.dir === rel && c.files && typeof c.files === "object") old = c.files;
  } catch { /* nessuna cache */ }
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
  if (changed) {
    try {
      mkdirSync(dirname(cacheFile), { recursive: true });
      writeFileAtomic(cacheFile, JSON.stringify({ v: VERSION, kind, dir: rel, files: next }));
    } catch { /* la cache è un'ottimizzazione */ }
  }
  return out;
}
