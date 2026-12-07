import assert from "node:assert/strict";
import { test } from "node:test";
import { formatAmount } from "../src/assets.ts";

test("formatAmount trims trailing zeros and keeps the sign", () => {
  assert.equal(formatAmount(12345000n), "1.2345");
  assert.equal(formatAmount("10000000"), "1");
  assert.equal(formatAmount(1n), "0.0000001");
  assert.equal(formatAmount(-15000000n), "-1.5");
  assert.equal(formatAmount(0n), "0");
});

test("formatAmount respects other decimals", () => {
  assert.equal(formatAmount(1234n, 2), "12.34");
  assert.equal(formatAmount(500n, 0), "500");
});
