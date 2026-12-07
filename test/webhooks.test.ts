import assert from "node:assert/strict";
import { test } from "node:test";
import { backoffSecs, signPayload, verifySignature } from "../src/services/webhooks.ts";

const secret = "whsec_test";
const body = '{"id":"1","type":"redemption.settled"}';

test("a signature made with the secret verifies", () => {
  const now = 1_800_000_000;
  assert.equal(verifySignature(secret, body, signPayload(secret, body, now), 300, now), true);
});

test("a changed body, wrong secret or stale timestamp fails", () => {
  const now = 1_800_000_000;
  const header = signPayload(secret, body, now);
  assert.equal(verifySignature(secret, body + " ", header, 300, now), false);
  assert.equal(verifySignature("whsec_other", body, header, 300, now), false);
  assert.equal(verifySignature(secret, body, header, 300, now + 301), false);
});

test("retry backoff doubles from 30 seconds", () => {
  assert.deepEqual([1, 2, 3, 4].map(backoffSecs), [30, 60, 120, 240]);
});
