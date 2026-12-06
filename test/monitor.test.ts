import assert from "node:assert/strict";
import { test } from "node:test";
import { diff, severityOf } from "../src/services/monitor.ts";

test("diff lists changed leaves with their paths", () => {
  const before = { flags: { auth_revocable: true, auth_required: true }, signers: [{ key: "A", weight: 1 }] };
  const after = { flags: { auth_revocable: false, auth_required: true }, signers: [{ key: "A", weight: 1 }, { key: "B", weight: 1 }] };
  assert.deepEqual(
    diff(before, after).map((c) => c.path),
    ["flags.auth_revocable", "signers"],
  );
});

test("losing freeze or clawback ability is critical, gaining it is a warning", () => {
  assert.equal(severityOf({ path: "flags.auth_revocable", before: true, after: false }), "critical");
  assert.equal(severityOf({ path: "flags.auth_clawback_enabled", before: false, after: true }), "warning");
  assert.equal(severityOf({ path: "admin", before: "G1", after: "G2" }), "critical");
  assert.equal(severityOf({ path: "policies.C1.policy.fee_bps", before: 10, after: 20 }), "warning");
});

test("identical snapshots produce no changes", () => {
  assert.deepEqual(diff({ a: { b: [1, 2] } }, { a: { b: [1, 2] } }), []);
});
