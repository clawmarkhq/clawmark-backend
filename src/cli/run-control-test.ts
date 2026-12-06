/**
 * Runs one control test from the command line and prints the result.
 *   npm run control:run -- CMUSD [amount]
 * `amount` is in whole tokens (default 1).
 */
import { assetById } from "../assets.js";
import { deployment } from "../config.js";
import { one, pool } from "../db.js";
import { runControlTest } from "../services/controlTests.js";

const [assetId = "CMUSD", amountArg = "1"] = process.argv.slice(2);
const asset = assetById(assetId);
const amount = BigInt(Math.round(Number(amountArg) * 10 ** asset.decimals));
const holder = deployment.accounts.control_test_holder;

const row = await one<{ id: number }>(
  "insert into control_tests (asset_id, holder, amount, status) values ($1, $2, $3, 'running') returning id",
  [asset.id, holder, amount.toString()],
);
const id = row!.id;
console.log(`Control test #${id} on ${asset.id} (${asset.kind}) against ${holder}`);
try {
  await runControlTest(id, asset, holder, amount);
} catch (err) {
  await pool.query("update control_tests set status='error', error=$2, finished_at=now() where id=$1", [id, (err as Error).message]);
  console.error(`Error: ${(err as Error).message}`);
}
const done = await one("select status, registry_run_id, registry_tx, evidence_hash, evidence_uri, evidence_attach_tx, evidence from control_tests where id=$1", [id]);
for (const s of done.evidence?.steps ?? []) {
  console.log(`  ${s.passed ? "PASS" : "FAIL"}  ${s.name}${s.simulated ? " (simulated)" : ""}${s.tx_hash ? "  tx " + s.tx_hash : ""}${s.op_result_codes?.length ? "  " + s.op_result_codes.join(",") : ""}`);
}
console.log(`Status: ${done.status}`);
if (done.evidence_hash) {
  console.log(`Registry run #${done.registry_run_id} tx ${done.registry_tx}`);
  console.log(`Evidence ${done.evidence_hash}`);
  console.log(`Anchored on chain in tx ${done.evidence_attach_tx}`);
}
await pool.end();
