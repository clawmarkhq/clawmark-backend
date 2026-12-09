/**
 * Redemption operations: mirror the on-chain queue, act on requests, and
 * compute the timing figures for the public page.
 */
import { HttpError } from "../http-error.js";
import { assetByContract } from "../assets.js";
import { deployment, env, network, signer } from "../config.js";
import { audit, one, query } from "../db.js";
import { addr, bytes32, sym, u64 } from "../stellar/args.js";
import { invoke, view, type TxOutcome } from "../stellar/chain.js";
import { jsonSafe, sha256Hex } from "../util/json.js";

const QUEUE = deployment.contracts.redemption_queue;

/** A contracttype enum variant comes back as `["Variant"]`. */
const variant = (v: unknown): string => (Array.isArray(v) ? String(v[0]) : String(v));
const ts = (secs: unknown): Date | null => {
  const n = Number(secs);
  return n > 0 ? new Date(n * 1000) : null;
};
const hex = (v: unknown): string | null => (v ? Buffer.from(v as Uint8Array).toString("hex") : null);

/** Reads request `id` from the contract and upserts our mirror row. */
export async function syncRequest(id: bigint | number, txHash?: string, ledger?: number) {
  const r = await view<Record<string, any> | null>(QUEUE, "get_request", [u64(id)]);
  if (!r) return null;
  const row = {
    id: r.id.toString(),
    asset_contract: r.asset,
    holder: r.holder,
    amount: r.amount.toString(),
    payout_ref: hex(r.payout_ref),
    status: variant(r.status),
    requested_at: ts(r.requested_at),
    ack_deadline: ts(r.ack_deadline),
    settle_deadline: ts(r.settle_deadline),
    accepted_at: ts(r.accepted_at),
    closed_at: ts(r.closed_at),
    breached: Boolean(r.breached),
    cash_ref_hash: hex(r.cash_ref_hash),
    rail: r.rail ?? null,
    reason: r.reason ?? null,
  };
  await query(
    `insert into redemptions (id, asset_contract, holder, amount, payout_ref, status, requested_at,
       ack_deadline, settle_deadline, accepted_at, closed_at, breached, cash_ref_hash, rail, reason,
       request_tx, last_tx, updated_ledger, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16,$17, now())
     on conflict (id) do update set status=excluded.status, accepted_at=excluded.accepted_at,
       closed_at=excluded.closed_at, breached=excluded.breached, cash_ref_hash=excluded.cash_ref_hash,
       rail=excluded.rail, reason=excluded.reason,
       last_tx=coalesce(excluded.last_tx, redemptions.last_tx),
       updated_ledger=greatest(coalesce(excluded.updated_ledger, 0), coalesce(redemptions.updated_ledger, 0)),
       updated_at=now()`,
    [
      row.id, row.asset_contract, row.holder, row.amount, row.payout_ref, row.status, row.requested_at,
      row.ack_deadline, row.settle_deadline, row.accepted_at, row.closed_at, row.breached,
      row.cash_ref_hash, row.rail, row.reason, txHash ?? null, ledger ?? null,
    ],
  );
  return row;
}

async function requireOpen(id: number) {
  const r = await one("select * from redemptions where id=$1", [id]);
  if (!r) throw new HttpError(404, `Redemption ${id} not found`);
  return r;
}

// Kept here as well so existing imports of HttpError from this module still work.
export { HttpError };

async function act(method: string, args: Parameters<typeof invoke>[0]["args"]): Promise<TxOutcome> {
  return invoke({ contractId: QUEUE, method, args, source: signer("operator") });
}

export async function accept(id: number, userId: number) {
  const r = await requireOpen(id);
  if (r.status !== "Requested") throw new HttpError(409, `Request is ${r.status}`);
  const o = await act("accept", [addr(signer("operator").publicKey()), u64(id)]);
  await audit(userId, "redemption.accept", String(id), { tx: o.hash });
  return { tx: o.hash, request: await syncRequest(id, o.hash, o.ledger) };
}

export async function reject(id: number, reason: string, userId: number) {
  const r = await requireOpen(id);
  if (!["Requested", "Accepted"].includes(r.status)) throw new HttpError(409, `Request is ${r.status}`);
  if (!/^[a-z0-9_]{1,32}$/.test(reason)) throw new HttpError(400, "reason must be a short code: a-z, 0-9, _ (max 32)");
  const o = await act("reject", [addr(signer("operator").publicKey()), u64(id), sym(reason)]);
  await audit(userId, "redemption.reject", String(id), { tx: o.hash, reason });
  return { tx: o.hash, request: await syncRequest(id, o.hash, o.ledger) };
}

/**
 * Settles a request. The plain cash reference is stored privately; only its
 * SHA-256 goes on chain. On testnet every reference is marked as a test
 * reference, because no real payment exists behind it.
 */
export async function settle(id: number, cashRef: string, rail: string, userId: number) {
  const r = await requireOpen(id);
  if (!["Requested", "Accepted"].includes(r.status)) throw new HttpError(409, `Request is ${r.status}`);
  if (!/^[a-z0-9_]{1,32}$/.test(rail)) throw new HttpError(400, "rail must be a short code, e.g. wire, ach, sepa");
  if (cashRef.trim().length < 4) throw new HttpError(400, "cash_ref is required");
  const hash = sha256Hex(cashRef.trim());
  await query(
    `insert into redemption_cash_refs (redemption_id, cash_ref, cash_ref_hash, rail, test_reference, recorded_by)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (redemption_id) do update set cash_ref=excluded.cash_ref, cash_ref_hash=excluded.cash_ref_hash,
       rail=excluded.rail, recorded_by=excluded.recorded_by, recorded_at=now()`,
    [id, cashRef.trim(), hash, rail, network.isTestnet, userId],
  );
  try {
    const o = await act("settle", [addr(signer("operator").publicKey()), u64(id), bytes32(hash), sym(rail)]);
    await audit(userId, "redemption.settle", String(id), { tx: o.hash, cash_ref_hash: hash, rail });
    return { tx: o.hash, cash_ref_hash: hash, request: await syncRequest(id, o.hash, o.ledger) };
  } catch (err) {
    // Keep private references only for settlements that happened.
    await query("delete from redemption_cash_refs where redemption_id=$1", [id]);
    throw err;
  }
}

/**
 * Flags open requests whose settle deadline has passed. `flag_overdue` is
 * open to anyone on chain; the operator key pays the fee here.
 */
export async function flagOverdue(): Promise<number> {
  if (!env.AUTO_FLAG_OVERDUE) return 0;
  const due = await query<{ id: string }>(
    `select id from redemptions where status in ('Requested','Accepted') and not breached
       and settle_deadline < now()`,
  );
  for (const { id } of due) {
    try {
      const o = await act("flag_overdue", [u64(id)]);
      await syncRequest(BigInt(id), o.hash, o.ledger);
    } catch (err) {
      console.error(`flag_overdue ${id}: ${(err as Error).message}`);
    }
  }
  return due.length;
}

/**
 * Timing figures per asset. Percentiles come from our mirror of the
 * requests; the running totals come straight from the contract's `stats`.
 */
export async function redemptionTimes() {
  const rows = await query(
    `select asset_contract,
       count(*)::int as total,
       count(*) filter (where status='Settled')::int as settled,
       count(*) filter (where status in ('Requested','Accepted'))::int as open,
       count(*) filter (where breached)::int as breached,
       percentile_cont(0.5) within group (order by extract(epoch from closed_at - requested_at))
         filter (where status='Settled') as median_settle_secs,
       percentile_cont(0.9) within group (order by extract(epoch from closed_at - requested_at))
         filter (where status='Settled') as p90_settle_secs,
       max(extract(epoch from closed_at - requested_at)) filter (where status='Settled') as max_settle_secs,
       percentile_cont(0.5) within group (order by extract(epoch from accepted_at - requested_at))
         filter (where accepted_at is not null) as median_accept_secs,
       count(*) filter (where status='Settled' and closed_at <= settle_deadline)::int as settled_on_time,
       min(requested_at) filter (where status in ('Requested','Accepted')) as oldest_open_at,
       max(closed_at) filter (where status='Settled') as last_settled_at
     from redemptions group by asset_contract`,
  );
  const byAsset = Object.fromEntries(rows.map((r) => [r.asset_contract, r]));
  const listed = await view<string[]>(QUEUE, "assets");
  const out = [];
  for (const contract of listed) {
    const config = jsonSafe(await view(QUEUE, "asset_config", [addr(contract)])) as Record<string, any>;
    const onchain = jsonSafe(await view(QUEUE, "stats", [addr(contract)])) as Record<string, any>;
    const managed = assetByContract(contract);
    const computed = byAsset[contract] ?? null;
    out.push({
      contract,
      asset: managed?.id ?? contract,
      kind: variant(config.kind),
      decimals: managed?.decimals ?? 7,
      enabled: config.enabled,
      policy: {
        ack_window_secs: Number(config.policy.ack_window_secs),
        settle_window_secs: Number(config.policy.settle_window_secs),
        fee_bps: Number(config.policy.fee_bps),
        min_amount: config.policy.min_amount,
        policy_hash: config.policy.policy_hash,
        policy_url: managed ? deployment.policy_base_url + managed.policyFile : null,
      },
      onchain_stats: onchain,
      times: computed && {
        total: computed.total,
        settled: computed.settled,
        open: computed.open,
        breached: computed.breached,
        median_settle_secs: num(computed.median_settle_secs),
        p90_settle_secs: num(computed.p90_settle_secs),
        max_settle_secs: num(computed.max_settle_secs),
        median_accept_secs: num(computed.median_accept_secs),
        on_time_rate: computed.settled ? computed.settled_on_time / computed.settled : null,
        oldest_open_at: computed.oldest_open_at,
        last_settled_at: computed.last_settled_at,
      },
    });
  }
  return out;
}

const num = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v)));

export async function recentSettled(contract: string | undefined, limit = 20) {
  return query(
    `select id, asset_contract, holder, amount, rail, breached, requested_at, accepted_at, closed_at,
        extract(epoch from closed_at - requested_at)::bigint as settle_secs, cash_ref_hash, last_tx
     from redemptions where status='Settled' and ($1::text is null or asset_contract=$1)
     order by closed_at desc limit $2`,
    [contract ?? null, limit],
  );
}
