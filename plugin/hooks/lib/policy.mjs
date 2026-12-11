// Policy unica dei guard (29/10/2026, decisione dell'utente: «una sola policy per profilo» invece della condizione
// "esplorazione vera" ripetuta in sette file e delle patch datate). I profili e le capacità sono dichiarati in
// hooks/lib/policy-profiles.json (fonte unica; docs/POLICY.md si genera da lì con scripts/admin/policy-doc.mjs).
//   profileOf(session, envType?) → "senza-sessione" | "produzione" | "piano" | "esplorazione" | "standard"
//   allows(session, capability, envType?, { verified }?) → true solo se il profilo concede la capacità, anche
//   condizionata al tipo di ambiente e alla sua verifica (capacità ignota ⇒ false)
// Fail-closed: profilo o capacità sconosciuti ⇒ false. Leggero: un solo JSON letto all'import, niente YAML né DB.
import { readFileSync } from "node:fs";

export const POLICY = JSON.parse(readFileSync(new URL("./policy-profiles.json", import.meta.url), "utf8"));
const EXPLORE_ENVS = new Set(["sandbox", "preprod"]);

export function profileOf(session, envType = session?.env?.type ?? null) {
  if (!session || typeof session !== "object") return "senza-sessione";
  if (envType === "prod") return "produzione";
  if (session.active_plan) return "piano";
  if (session.mode === "esplorazione" && EXPLORE_ENVS.has(envType)) return "esplorazione";
  return "standard";
}

// 11/12/2026 (punti aperti, punto 8, decisione dell'utente): una capacità può valere { ambienti: [tipi], verificato: true }
// — concessa solo con un ambiente di uno di quei tipi e, con verificato, con l'impronta verificata da env-check
// (host_non_dichiarati nei profili standard e piano: sandbox e pre-produzione verificate). Ogni altra forma (chiavi ignote,
// verificato non booleano, ambienti non in lista) ⇒ negata (fail-closed).
const COND_KEYS = new Set(["ambienti", "verificato"]);
export function granted(value, envType, verified) {
  if (value === true) return true;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((k) => !COND_KEYS.has(k))) return false;
  if (!Array.isArray(value.ambienti) || typeof envType !== "string" || !value.ambienti.includes(envType)) return false;
  if (Object.hasOwn(value, "verificato") && typeof value.verificato !== "boolean") return false;
  return value.verificato !== true || verified === true;
}

// `verified` (facoltativo): impronta dell'ambiente verificata; assente ⇒ session.env.verified.
export function allows(session, capability, envType, { verified } = {}) {
  if (!Object.hasOwn(POLICY.capabilities, capability)) return false;
  const type = envType === undefined ? session?.env?.type ?? null : envType;
  const p = POLICY.profiles[profileOf(session, type)];
  return granted(p?.[capability], type, verified ?? session?.env?.verified === true);
}
