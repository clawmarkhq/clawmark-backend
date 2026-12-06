import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { EVIDENCE_SCHEMA, hashPack, signPack, verifyPack, type EvidencePack } from "../src/evidence.ts";
import { canonicalJson } from "../src/util/json.ts";

const pack: EvidencePack = {
  schema: EVIDENCE_SCHEMA,
  network: "testnet",
  network_passphrase: "Test SDF Network ; September 2015",
  test_id: 1,
  asset: { id: "CMUSD", kind: "StellarAsset" },
  holder: "GANMGBNEBL7GP5DF7M3EWR6XIUCBZE4KTSPZFDPKSGLTK3EC22XKXAEQ",
  amount: "1",
  started_at: "2026-12-06T00:00:00.000Z",
  finished_at: "2026-12-06T00:01:00.000Z",
  preflight: { b: 2, a: 1 },
  steps: [{ name: "freeze", description: "d", expected: "success", passed: true, simulated: false, tx_hash: "ab" }],
  registry_run: null,
  summary: { passed: true, failed_steps: [] },
  notes: [],
};

test("canonical JSON sorts keys at every level and turns bigint into strings", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2n, c: [3, { z: 1, y: 2 }] } }), '{"a":{"c":[3,{"y":2,"z":1}],"d":"2"},"b":1}');
});

test("a signed pack verifies, and any edit breaks it", () => {
  const key = Keypair.random();
  const signed = signPack(pack, key);
  assert.equal(signed.signature!.signer, key.publicKey());
  assert.deepEqual(verifyPack(signed), { ok: true, hash: hashPack(pack) });

  const edited = { ...signed, steps: [{ ...signed.steps[0], passed: false }] };
  assert.equal(verifyPack(edited).ok, false);
});

test("key order does not change the hash", () => {
  const reordered = { ...pack, preflight: { a: 1, b: 2 } };
  assert.equal(hashPack(reordered), hashPack(pack));
});

test("a signature from another key does not verify", () => {
  const signed = signPack(pack, Keypair.random());
  const forged = { ...signed, signature: { ...signed.signature!, signer: Keypair.random().publicKey() } };
  assert.equal(verifyPack(forged).ok, false);
});

test("canonical JSON drops undefined values and keeps null", () => {
  assert.equal(canonicalJson({ a: undefined, b: null, c: [undefined] }), '{"b":null,"c":[null]}');
});
