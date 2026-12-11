// 11/12/2026 — revisione di sicurezza della capacità host_non_dichiarati: il blocco dei nomi di rete locale guardava solo il
// nome, e un nome pubblico che risolve su 127.0.0.1, 169.254.169.254 o una rete privata lo aggirava. hooks/lib/host-resolve.mjs
// risolve l'host non dichiarato e nega se un indirizzo qualunque è locale o privato, o se la risoluzione fallisce. Gli host di
// allowed_hosts non si risolvono (li ha dichiarati l'utente). I test usano la tabella DNS finta JVC_TEST_DNS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decisionOf, reasonOf } from "../helpers/hook-env.mjs";
import { envWs, browserCall } from "../helpers/env-fixture.mjs";
import { privateAddress, resolveUndeclared } from "../../hooks/lib/host-resolve.mjs";

const DT = "mcp__chrome-devtools__";
const silent = (r) => r.status === 0 && r.stdout.trim() === "";
const nav = (ws, url, dns) => browserCall("guard-environment", ws, `${DT}navigate_page`, { type: "url", url }, {}, { JVC_TEST_DNS: JSON.stringify(dns) });

test("indirizzi: loopback, privati, link-local, CGNAT, ULA, multicast e IPv4 incapsulato sono locali; i pubblici no", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "224.0.0.1", "255.255.255.255", "::", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "fe80::1", "fe80::1%eth0",
    "fd00::1", "ff02::1", "64:ff9b::a00:1", "2002:c0a8:101::1", "non-un-indirizzo", "1:2:3",
    "64:ff9b:1::a00:1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "2001:db8::1", "2001:10::1", "::7f00:1", "::127.0.0.1", "100::1", "3fff::1:2"]) assert.equal(privateAddress(a), true, a);
  for (const a of ["8.8.8.8", "52.1.2.3", "172.32.0.1", "2a00:1450:4001:80b::200e", "2606:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808"]) {
    assert.equal(privateAddress(a), false, a);
  }
});

test("risoluzione: basta un indirizzo locale fra tanti per negare; nessun indirizzo o errore ⇒ negato", () => {
  assert.ok(resolveUndeclared("a.example", { lookup: () => ({ addrs: ["93.184.216.34"] }) }).ok);
  assert.match(resolveUndeclared("b.example", { lookup: () => ({ addrs: ["93.184.216.34", "10.0.0.5"] }) }).reason, /locale o privato \(10\.0\.0\.5\)/);
  assert.match(resolveUndeclared("c.example", { lookup: () => ({ addrs: [] }) }).reason, /non risolvibile/);
  assert.match(resolveUndeclared("d.example", { lookup: () => ({ error: "ENOTFOUND" }) }).reason, /non risolvibile: d\.example \(ENOTFOUND\)/);
});

for (const type of ["sandbox", "preprod"]) {
  test(`${type} verificato: host non dichiarato che risolve su loopback, metadati cloud o rete privata ⇒ negato; pubblico ⇒ ammesso`, () => {
    const ws = envWs({ env: type, scope: "ADM" });
    for (const [host, addr] of [["127.0.0.1.nip.io", "127.0.0.1"], ["meta.attacker.example", "169.254.169.254"], ["intranet.attacker.example", "10.20.30.40"], ["v6.attacker.example", "::1"]]) {
      const r = nav(ws, `https://${host}/`, { [host]: [addr] });
      assert.equal(decisionOf(r), "deny", host);
      assert.match(reasonOf(r), /risolve su un indirizzo locale o privato/);
      assert.match(reasonOf(r), /allowed_hosts/);
    }
    const ok = nav(ws, "https://docs.fornitore.example/guida", { "docs.fornitore.example": ["93.184.216.34"] });
    assert.ok(silent(ok), reasonOf(ok));
  });
}

test("host non risolvibile ⇒ negato (fail-closed)", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const r = nav(ws, "https://nessuno.example/", {});
  assert.equal(decisionOf(r), "deny");
  assert.match(reasonOf(r), /host non risolvibile: nessuno\.example/);
});

test("host dichiarato in allowed_hosts: nessuna risoluzione, ammesso anche se il DNS finto lo manderebbe su un IP privato", () => {
  const ws = envWs({ env: "sandbox", scope: "ADM" });
  const r = nav(ws, "https://acme-sbx.jaggaer.com/home", { "acme-sbx.jaggaer.com": ["10.0.0.1"] });
  assert.ok(silent(r), reasonOf(r));
});

test("la tabella DNS finta vale solo dentro node --test (NODE_TEST_CONTEXT)", () => {
  const prev = process.env.NODE_TEST_CONTEXT;
  const prevDns = process.env.JVC_TEST_DNS;
  try {
    process.env.JVC_TEST_DNS = JSON.stringify({ "*": ["93.184.216.34"] });
    delete process.env.NODE_TEST_CONTEXT;
    // senza NODE_TEST_CONTEXT la tabella si ignora: un nome .invalid (RFC 6761) non si risolve mai davvero
    assert.match(resolveUndeclared("host-dns-test.invalid").reason ?? "", /non risolvibile|non riuscita/);
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev;
    if (prevDns === undefined) delete process.env.JVC_TEST_DNS; else process.env.JVC_TEST_DNS = prevDns;
  }
});
