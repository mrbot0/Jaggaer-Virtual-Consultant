// 10/12/2026 (ciclo di bug fixing 4, fallimenti silenziosi): regola dell'utente — «quando va in errore non si deve bloccare
// subito ma deve fare quello che può e tracciare l'errore». Ogni caso qui sotto era un errore inghiottito (catch vuoto,
// null, elenco vuoto) che portava a un esito sbagliato: dati persi, promozioni contro una contraddizione, nomi non
// pseudonimizzati, certificati falsi, Defect doppi. Ora: si prosegue con il resto, l'errore è nel risultato, e quando
// proseguire non è sicuro (un'azione irreversibile) si rifiuta prima di agire. Cartelle temporanee, mai dati reali.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { writeCompensations } from "../../scripts/lib/compensations-store.mjs";
import { openContradictions as promotionCtr, decide } from "../../scripts/run/promotion.mjs";
import { runChecks } from "../../scripts/run/checks-run.mjs";
import { openContradictions as lifecycleCtr, customerNames } from "../../scripts/kb/lifecycle.mjs";
import { PseudonymError } from "../../scripts/digest/pseudonymize.mjs";
import { weekly, run as weeklyRun } from "../../scripts/digest/weekly.mjs";
import { retention } from "../../scripts/admin/retention.mjs";
import { priorPublication } from "../../scripts/xray/defect.mjs";
import { buildPayload } from "../../scripts/xray/build-payload.mjs";
import { reindex } from "../../scripts/kb/reindex.mjs";
import { openDb } from "../../scripts/kb/db.mjs";
import { mkWs, seedSession } from "../helpers/hook-env.mjs";
import { flw, writeItem } from "../helpers/wp09b-items.mjs";
import { ws09d, withSession, say, cli } from "../helpers/wp09d.mjs";

const tmp = (p) => realpathSync.native(mkdtempSync(join(tmpdir(), p)));
const put = (f, text) => { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, text); return f; };
const SALT = { JVC_PSEUDO_SALT: "0123456789abcdef0123" };
const DAY = 86400000;
async function captured(fn) {
  const out = []; const err = [];
  const log = console.log; const error = console.error;
  console.log = (s) => out.push(String(s)); console.error = (s) => err.push(String(s));
  try { return { code: await fn(), out, err }; } finally { console.log = log; console.error = error; }
}

// ——— A. compensazioni: un compensations.yaml illeggibile non si sovrascrive (le compensazioni pendenti erano perse) ———
test("compensations-store: compensations.yaml illeggibile ⇒ errore chiaro e file intatto (prima: riscritto con la sola voce nuova)", () => {
  const runDir = tmp("jvc-fs-comp-");
  const f = put(join(runDir, "compensations.yaml"), "compensations:\n  - { plan: PLAN.ACME.T.0001, step: 2, kind: cancel, status: pending\n");
  const before = readFileSync(f, "utf8");
  assert.throws(() => writeCompensations(runDir, [{ plan: "PLAN.ACME.T.0001", step: 3, kind: "close", status: "pending" }]), /compensations\.yaml illeggibile/);
  assert.equal(readFileSync(f, "utf8"), before, "le compensazioni pendenti restano sul disco");
});

// ——— B. promozione dei casi: una CTR illeggibile non vale come «nessuna contraddizione» ———
test("promotion: una CTR illeggibile blocca la promozione (prima: ignorata, e il caso passava a promoted)", () => {
  const ws = tmp("jvc-fs-prom-");
  put(join(ws, "customers/ACME/contradictions/CTR-0001.yaml"), "id: L.ACME.CAT.CTR.0001\na_code: C.ACME.CAT.FLW.0002\nstatus: [aperta\n");
  const open = promotionCtr(ws, "ACME");
  assert.equal(open.length, 1, JSON.stringify(open));
  assert.equal(open[0].unreadable, true);
  const caso = { id: "NRT.ACME.CAT.POS.0001", state: "shadow", derivation: { from: ["C.ACME.CAT.FLW.0002"] } };
  const results = ["R1", "R2", "R3"].map((run) => ({ run, status: "green" }));
  const d = decide(caso, { results, openCtr: open });
  assert.equal(d.to, "shadow", d.reason);
  assert.match(d.reason, /illeggibile/);
});

// ——— C. checks-run: un check che va in errore o un CHK illeggibile non fermano gli altri e non spariscono ———
const CRUN = "RUN.ACME.20261118.1000.XSC";
function checksWs() {
  const ws = tmp("jvc-fs-chk-");
  const chk = (id, cluster, how) => put(join(ws, "product/kb/scopes/XSC/checks", `${id}.yaml`), YAML.stringify({ id, type: "CHK", title: `check ${id}`, kind: "pre", cluster: [cluster], how }));
  chk("S.STD.XSC.CHK.0901", "CL-T01", { script: "duplicate-test-suppliers" });
  chk("S.STD.XSC.CHK.0902", "CL-T01", { verb: "READ", target: "S.STD.XSC.SEL.0001", expect: "visibile" });
  put(join(ws, "product/kb/scopes/XSC/checks/S.STD.XSC.CHK.0903.yaml"), "id: S.STD.XSC.CHK.0903\ncluster: [CL-T01]\nhow: { script: env-verified\n");
  put(join(ws, "product/kb/scopes/XSC/checks/S.STD.XSC.CHK.0904.yaml"), "id: S.STD.XSC.CHK.0904\ncluster: [CL-ALTRO]\nhow: { script: env-verified\n");
  // created.yaml corrotto: duplicate-test-suppliers va in errore
  put(join(ws, "customers/ACME/runs", CRUN, "created.yaml"), "created: [rotto\n");
  return ws;
}

test("checks-run: un check in errore diventa fail con il motivo e gli altri proseguono; un CHK illeggibile del cluster è un fail, non un check sparito", () => {
  const ws = checksWs();
  const r = runChecks({ ws, customer: "ACME", session: {}, run: CRUN, now: new Date() }, { cluster: "CL-T01" });
  const by = Object.fromEntries(r.results.map((x) => [x.code, x]));
  assert.equal(by["S.STD.XSC.CHK.0901"].status, "fail"); assert.match(by["S.STD.XSC.CHK.0901"].detail, /errore/);
  assert.equal(by["S.STD.XSC.CHK.0902"].status, "browser", "il check successivo si esegue comunque");
  assert.equal(by["S.STD.XSC.CHK.0903"]?.status, "fail", JSON.stringify(r.results)); assert.match(by["S.STD.XSC.CHK.0903"].detail, /illeggibile/);
  assert.equal(by["S.STD.XSC.CHK.0904"], undefined, "un CHK illeggibile di un altro cluster non entra");
  assert.equal(r.blocked, true);
  // il solo CHK richiesto è illeggibile: fail, non «nessun check»
  const only = runChecks({ ws, customer: "ACME", session: {}, run: CRUN, now: new Date() }, { codes: ["S.STD.XSC.CHK.0903"] });
  assert.deepEqual(only.results.map((x) => [x.code, x.status]), [["S.STD.XSC.CHK.0903", "fail"]]);
  assert.equal(only.blocked, true);
});

// ——— D. lifecycle e digestione: contraddizioni e nomi del profilo ———
test("lifecycle openContradictions: un errore del DB che non è «tabella assente» si propaga; una CTR illeggibile che cita l'item conta come aperta", () => {
  const ws = tmp("jvc-fs-lcy-");
  const malformed = { prepare() { throw new Error("database disk image is malformed"); } };
  assert.throws(() => lifecycleCtr(malformed, ws, "ACME", "L.ACME.CAT.FLW.0004"), /malformed/);
  const noTable = { prepare() { throw new Error("no such table: contradictions"); } };
  assert.deepEqual(lifecycleCtr(noTable, ws, "ACME", "L.ACME.CAT.FLW.0004"), []);
  put(join(ws, "customers/ACME/kb/scopes/CAT/contradictions/L.ACME.CAT.CTR.0001.yaml"), "id: L.ACME.CAT.CTR.0001\na_code: L.ACME.CAT.FLW.0004\nb_code: [rotto\n");
  assert.deepEqual(lifecycleCtr(noTable, ws, "ACME", "L.ACME.CAT.FLW.0004"), ["L.ACME.CAT.CTR.0001"]);
  assert.deepEqual(lifecycleCtr(noTable, ws, "ACME", "L.ACME.CAT.FLW.0005"), [], "una CTR illeggibile che non cita l'item non conta");
});

test("customerNames: un profilo illeggibile ⇒ PseudonymError (prima: saltato, e i nomi del cliente uscivano in chiaro)", () => {
  const ws = tmp("jvc-fs-names-");
  put(join(ws, "customers/ACME/profile/profile.yaml"), "name: Acme Industrie S.p.A.\npeople: [Mario Rossi\n");
  assert.throws(() => customerNames(ws, "ACME"), (e) => e instanceof PseudonymError && /profilo/.test(e.message));
});

test("digest-weekly: il cliente con il profilo illeggibile è saltato e tracciato (pseudonimizzazione), gli altri si digeriscono", async () => {
  const w = tmp("jvc-fs-wk-");
  for (const d of ["product/kb", "customers/ACME/kb", "customers/BADP/kb"]) mkdirSync(join(w, d), { recursive: true });
  openDb(join(w, "customers/ACME/knowledge.db")).close();
  openDb(join(w, "customers/BADP/knowledge.db")).close();
  put(join(w, "customers/BADP/profile/profile.yaml"), "name: Bad Partners S.r.l.\npeople: [Giulia Verdi\n");
  const r = await weekly({ ws: w, env: SALT, now: new Date("2026-11-18T12:00:00Z") });
  const e = r.errors.find((x) => x.step === "pseudonimizzazione");
  assert.ok(e, JSON.stringify(r.errors));
  assert.match(e.customer, /^CUST-[0-9a-f]{10}$/);
  assert.ok(!/BADP|Bad Partners|Giulia/.test(JSON.stringify(r)), "nulla del cliente in chiaro");
  const acme = Object.entries(r.reindexed).find(([k, v]) => k !== "product" && v && !v.skipped);
  assert.ok(acme, `l'altro cliente si reindicizza: ${JSON.stringify(r.reindexed)}`);
});

test("digest-weekly CLI: con errori per cliente ⇒ ok:false, partial:true ed exit 2 (prima: ok:true ed exit 0)", async () => {
  const w = tmp("jvc-fs-wkcli-");
  for (const d of ["product/kb", "customers/ACME/kb", "customers/BADC/kb"]) mkdirSync(join(w, d), { recursive: true });
  openDb(join(w, "customers/ACME/knowledge.db")).close();
  writeFileSync(join(w, "customers/BADC/knowledge.db"), "questo non è un database SQLite ".repeat(200));
  const r = await captured(() => weeklyRun(["--workspace", w, "--date", "2026-11-18", "--json"], SALT));
  assert.equal(r.code, 2, r.out.join("\n"));
  const j = JSON.parse(r.out.at(-1));
  assert.equal(j.ok, false); assert.equal(j.partial, true); assert.ok(j.errors.length >= 1);
  assert.ok(j.report_file, "il report c'è comunque");
});

// ——— E. retention: una rimozione non riuscita non finisce nel certificato come rimossa e non ferma le altre ———
test("retention --apply: un percorso che non si rimuove resta (fallito, tracciato), gli altri si rimuovono; certificato «parziale» con i soli rimossi", async () => {
  const ws = ws09d("jvc-fs-ret-");
  withSession(ws);
  const old = (rel) => { const f = put(join(ws, rel), "x\n"); const t = new Date(Date.now() - 40 * DAY); utimesSync(f, t, t); return f; };
  const busy = old("customers/ACME/explore/pages/home-aaaa1111.txt");
  const other = old("customers/ACME/explore/pages/list-cccc3333.txt");
  await retention({ ws, customer: "ACME" });
  const token = say(ws, "APPROVO RETENTION ACME").last.hash;
  const remove = (abs, o) => { if (abs.endsWith("home-aaaa1111.txt")) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }); rmSync(abs, o); };
  const r = await retention({ ws, customer: "ACME", apply: true, token, sid: "sess-1", remove });
  assert.equal(r.removed, 1, JSON.stringify(r));
  assert.equal(r.partial, true);
  assert.deepEqual(r.failed.map((x) => x.path), ["customers/ACME/explore/pages/home-aaaa1111.txt"]);
  assert.match(r.failed[0].error, /EBUSY/);
  assert.ok(existsSync(busy)); assert.ok(!existsSync(other));
  const cert = JSON.parse(readFileSync(r.certificate, "utf8"));
  assert.equal(cert.status, "parziale");
  assert.deepEqual(cert.removed.map((x) => x.path), ["customers/ACME/explore/pages/list-cccc3333.txt"]);
  assert.deepEqual(cert.failed.map((x) => x.path), ["customers/ACME/explore/pages/home-aaaa1111.txt"]);
  const dep = JSON.parse(readFileSync(join(ws, ".jvc/retention/ACME.json"), "utf8"));
  assert.ok(dep.items["customers/ACME/explore/pages/home-aaaa1111.txt"], "il percorso non rimosso resta fra i deprecati");
  assert.equal(dep.items["customers/ACME/explore/pages/list-cccc3333.txt"], undefined);
});

// ——— F. purge: un file di product/ illeggibile che cita il cliente ferma la purge prima di consumare le approvazioni ———
test("purge: un file di product/ illeggibile che cita il cliente ⇒ elencato nella prova a secco e purge rifiutata (exit 3) senza consumare le approvazioni", () => {
  const ws = ws09d("jvc-fs-purge-");
  withSession(ws);
  writeItem(ws, flw("C.ACME.CAT.FLW.0001"));
  writeItem(ws, flw("S.STD.CAT.FLW.0001", { promoted_from: "L.ACME.CAT.FLW.0009" }));
  put(join(ws, "product/kb/scopes/CAT/flows/S.STD.CAT.FLW.0003.yaml"), "id: S.STD.CAT.FLW.0003\npromoted_from: L.ACME.CAT.FLW.0010\nsteps: [rotto\n");
  openDb(join(ws, "customers", "ACME", "knowledge.db")).close();
  const a1 = say(ws, "APPROVO PURGE ACME DA Mario Rossi").last.hash.slice(0, 16);
  const a2 = say(ws, "APPROVO PURGE ACME DA Anna Bianchi").last.hash.slice(0, 16);
  const dry = cli("scripts/admin/purge.mjs", ["ACME", "--approval-1", a1, "--approval-2", a2, "--json"], { ws });
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.deepEqual(dry.json.product_unreadable, ["product/kb/scopes/CAT/flows/S.STD.CAT.FLW.0003.yaml"]);
  const r = cli("scripts/admin/purge.mjs", ["ACME", "--execute", "--approval-1", a1, "--approval-2", a2, "--json"], { ws });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.json.error, /illeggibil/);
  assert.ok(existsSync(join(ws, "customers", "ACME", "kb")), "nulla rimosso");
  const again = cli("scripts/admin/purge.mjs", ["ACME", "--approval-1", a1, "--approval-2", a2, "--json"], { ws });
  assert.equal(again.json.approvals.ok, true, "le approvazioni non sono state consumate");
});

// ——— G. defect: un file del Defect o una coda illeggibili non valgono come «mai pubblicato» ———
test("defect priorPublication: file illeggibile o coda illeggibile ⇒ rifiuto (prima: null ⇒ secondo Defect e file sovrascritto)", () => {
  const dir = tmp("jvc-fs-def-");
  assert.equal(priorPublication(join(dir, "assente.json"), null), null, "nessun file: si pubblica");
  const bad = put(join(dir, "rotto.json"), "{ \"published\": { \"key\": \"PROJ-7\" ");
  assert.throws(() => priorPublication(bad, null), (e) => e.code === 2 && /illeggibile/.test(e.message));
  const queued = put(join(dir, "coda.json"), JSON.stringify({ published: { queued: true, id: "Q-1" } }));
  const brokenQueue = { list() { throw new Error("queue.jsonl: Unexpected token"); } };
  assert.throws(() => priorPublication(queued, brokenQueue), (e) => e.code === 2 && /coda/.test(e.message));
  const ok = put(join(dir, "ok.json"), JSON.stringify({ published: { key: "PROJ-7" } }));
  assert.deepEqual(priorPublication(ok, null), { key: "PROJ-7", existing: true });
});

// ——— H. build-payload --scope: un payload precedente illeggibile non si sovrascrive (gli altri scope erano persi) ———
test("build-payload --scope: xray-payload.json illeggibile ⇒ errore e file intatto", async () => {
  const ws = mkWs("jvc-fs-pay-");
  seedSession(ws, { scope: "P2P" });
  const RUN = "RUN.ACME.20261118.1000.P2P"; const id = "NRT.ACME.P2P.POS.0012";
  const runDir = join(ws, "customers/ACME/runs", RUN);
  put(join(runDir, "cases", id, "plan.json"), JSON.stringify({ plan_id: `PLAN.${id}`, customer: "ACME", env: "sandbox", goal: "g", steps: [{ n: 1, verb: "NAVIGATE", action_class: "ACT-OBS" }] }));
  put(join(runDir, "results", `PLAN.${id}.yaml`), YAML.stringify({ plan_id: `PLAN.${id}`, status: "green" }));
  put(join(ws, "customers/ACME/tests/cases/P2P", `${id}.yaml`), YAML.stringify({ id, title: "Caso", alm: { test_key: "PROJ-12" } }));
  const f = put(join(runDir, "xray-payload.json"), "{ \"executions\": { \"CAT\": { \"testExecutionKey\": \"PROJ-90\" ");
  const before = readFileSync(f, "utf8");
  await assert.rejects(buildPayload(ws, { customer: "ACME", run: RUN, scope: "P2P", config: { attachments_cap: 5 } }), /illeggibile/);
  assert.equal(readFileSync(f, "utf8"), before, "le voci degli altri scope restano");
});

// ——— I. reindex: le unità illeggibili o incomplete sono tracciate e non fermano l'indice; la CLI dice «parziale» ———
const UNIT = { id: "U.DOC0013.0001", doc: "C.ACME.XSC.DOC.0013", type: "regola", hash: "h1", lang: "it", context: { section: "1", section_path: "1" }, text: "prima unità" };
test("reindex: un'unità illeggibile e una senza doc/type finiscono in errors, le altre si indicizzano (prima: saltata in silenzio / reindex annullato)", () => {
  const root = tmp("jvc-fs-ri-");
  mkdirSync(join(root, "kb"), { recursive: true });
  const dir = join(root, "sources/units/DOC0013");
  put(join(dir, "U.DOC0013.0001.yaml"), YAML.stringify(UNIT));
  put(join(dir, "U.DOC0013.0002.yaml"), "id: [rotto\n");
  put(join(dir, "U.DOC0013.0003.yaml"), YAML.stringify({ id: "U.DOC0013.0003", hash: "h3", text: "senza documento" }));
  const st = reindex(root, join(root, "knowledge.db"), { clustersDir: null });
  assert.equal(st.units_upserted, 1, JSON.stringify(st));
  const files = st.errors.map((e) => e.file.replace(/\\/g, "/"));
  assert.ok(files.some((x) => x.endsWith("U.DOC0013.0002.yaml")), JSON.stringify(st.errors));
  assert.ok(files.some((x) => x.endsWith("U.DOC0013.0003.yaml")), JSON.stringify(st.errors));
});

test("reindex CLI: errori di indicizzazione ⇒ ok:false, partial:true ed exit 2 (prima: ok:true ed exit 0)", () => {
  const root = tmp("jvc-fs-ricli-");
  mkdirSync(join(root, "kb"), { recursive: true });
  put(join(root, "sources/units/DOC0013/U.DOC0013.0001.yaml"), YAML.stringify(UNIT));
  put(join(root, "sources/units/DOC0013/U.DOC0013.0002.yaml"), "id: [rotto\n");
  const script = fileURLToPath(new URL("../../scripts/kb/reindex.mjs", import.meta.url));
  const r = spawnSync(process.execPath, [script, "--root", root, "--db", join(root, "knowledge.db"), "--json"], { encoding: "utf8", timeout: 60000 });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout.trim().split("\n").at(-1));
  assert.equal(j.ok, false); assert.equal(j.partial, true); assert.equal(j.units_upserted, 1);
  assert.match(r.stderr, /U\.DOC0013\.0002/);
});
