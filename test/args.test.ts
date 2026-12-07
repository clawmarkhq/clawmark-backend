import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, scValToNative } from "@stellar/stellar-sdk";
import { addr, bytes32, i128, sym, u64 } from "../src/stellar/args.ts";

test("integers round-trip through ScVal", () => {
  assert.equal(scValToNative(i128("123456789012345678901234567890")), 123456789012345678901234567890n);
  assert.equal(scValToNative(u64(42)), 42n);
});

test("addresses and symbols round-trip", () => {
  const g = Keypair.random().publicKey();
  assert.equal(scValToNative(addr(g)), g);
  assert.equal(scValToNative(sym("wire")), "wire");
});

test("bytes32 needs exactly 32 bytes of hex", () => {
  assert.equal(Buffer.from(scValToNative(bytes32("ab".repeat(32)))).toString("hex"), "ab".repeat(32));
  assert.throws(() => bytes32("ab"), /32 bytes/);
});
