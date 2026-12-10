// Il modulo `yaml` caricato solo quando un guard legge davvero un YAML (10/12/2026, punto 1 del piano velocità e
// stabilità: costo degli hook). Con `import YAML from "yaml"` in testa a guard-budget, orchestrazione e autonomia ogni
// processo di pre-dispatch per Bash, Agent e browser risolveva e compilava ~75 file CommonJS del pacchetto (≈ 100 ms su
// Windows, profilo --cpu-prof) anche senza leggere alcun YAML. Stesso modulo dell'import statico (condizione "node" di
// yaml/package.json ⇒ dist/index.js), stessa API: YAML.parse(testo, …).
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let mod = null;
const load = () => (mod ??= require("yaml"));

export const YAML = Object.freeze({
  parse: (...args) => load().parse(...args),
  stringify: (...args) => load().stringify(...args),
});
