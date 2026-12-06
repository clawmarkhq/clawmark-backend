/**
 * Mint and burn under four-eyes control.
 *
 * A `maker` files a request. A different user with the `checker` role
 * approves or rejects it. Only on approval does the backend sign and submit
 * the transaction. The rule that maker and checker differ is enforced here
 * and again by a database constraint.
 *
 * What the actions do on chain:
 * - classic asset: mint = SAC `mint(to, amount)`; burn = SAC
 *   `clawback(from, amount)`, which destroys the tokens at that address
 * - OpenZeppelin RWA: `mint(to, amount, operator)` / `burn(from, amount, operator)`
 */
import { StrKey } from "@stellar/stellar-sdk";
import { assetById } from "../assets.js";
import { signer } from "../config.js";
import { audit, one, pool, query } from "../db.js";
import { addr, i128 } from "../stellar/args.js";
import { invoke } from "../stellar/chain.js";
import { HttpError } from "./redemptions.js";
import { emit } from "./webhooks.js";

export async function createRequest(input: {
  makerId: number;
  assetId: string;
  action: "mint" | "burn";
  target: string;
  amount: bigint;
  reason: string;
}) {
  assetById(input.assetId);
  if (!StrKey.isValidEd25519PublicKey(input.target) && !StrKey.isValidContract(input.target)) {
    throw new HttpError(400, "target must be a G... account or C... contract address");
  }
  if (input.amount <= 0n) throw new HttpError(400, "amount must be positive");
  if (input.reason.trim().length < 3) throw new HttpError(400, "reason is required");
  const row = await one(
    `insert into mint_burn_requests (asset_id, action, target, amount, reason, maker_id)
     values ($1,$2,$3,$4,$5,$6) returning *`,
    [input.assetId, input.action, input.target, input.amount.toString(), input.reason.trim(), input.makerId],
  );
  await audit(input.makerId, `approval.create`, String(row.id), { ...row });
  await emit("approval.requested", row, `approval:${row.id}:requested`);
  return row;
}

/** Locks a pending request and records the checker's decision. */
async function decide(id: number, checkerId: number, status: "executing" | "rejected", note: string | null) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query("select * from mint_burn_requests where id=$1 for update", [id]);
    const req = rows[0];
    if (!req) throw new HttpError(404, `Request ${id} not found`);
    if (req.status !== "pending") throw new HttpError(409, `Request is already ${req.status}`);
    if (req.maker_id === checkerId) throw new HttpError(403, "The maker of a request cannot approve or reject it");
    const updated = await client.query(
      `update mint_burn_requests set status=$2, checker_id=$3, decided_at=now(), decision_note=$4
       where id=$1 returning *`,
      [id, status, checkerId, note],
    );
    await client.query("commit");
    return updated.rows[0];
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

export async function rejectRequest(id: number, checkerId: number, note: string | null) {
  const row = await decide(id, checkerId, "rejected", note);
  await audit(checkerId, "approval.reject", String(id), { note });
  await emit("approval.rejected", row, `approval:${id}:rejected`);
  return row;
}

export async function approveRequest(id: number, checkerId: number, note: string | null) {
  const req = await decide(id, checkerId, "executing", note);
  await audit(checkerId, "approval.approve", String(id), { note });
  const asset = assetById(req.asset_id);
  try {
    let outcome;
    if (asset.kind === "StellarAsset") {
      outcome = await invoke({
        contractId: asset.contractId,
        method: req.action === "mint" ? "mint" : "clawback",
        args: [addr(req.target), i128(req.amount)],
        source: signer("issuer"),
      });
    } else {
      const operator = signer("operator");
      outcome = await invoke({
        contractId: asset.contractId,
        method: req.action,
        args: [addr(req.target), i128(req.amount), addr(operator.publicKey())],
        source: operator,
      });
    }
    const row = await one(
      "update mint_burn_requests set status='executed', tx_hash=$2 where id=$1 returning *",
      [id, outcome.hash],
    );
    await emit("approval.executed", row, `approval:${id}:executed`);
    return row;
  } catch (err) {
    const row = await one(
      "update mint_burn_requests set status='failed', error=$2 where id=$1 returning *",
      [id, (err as Error).message.slice(0, 2000)],
    );
    await emit("approval.failed", row, `approval:${id}:failed`);
    return row;
  }
}

export async function listRequests(status?: string) {
  return query(
    `select r.*, m.name as maker_name, c.name as checker_name
     from mint_burn_requests r join users m on m.id=r.maker_id left join users c on c.id=r.checker_id
     where ($1::text is null or r.status=$1) order by r.id desc limit 200`,
    [status ?? null],
  );
}
