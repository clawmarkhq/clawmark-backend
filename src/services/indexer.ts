/**
 * Event indexer.
 *
 * Reads contract events for the queue, the control registry and every
 * managed asset from Stellar RPC `getEvents`, in ledger order, and keeps a
 * cursor so each event is processed once. Since Protocol 23 (CAP-67),
 * classic operations such as SetTrustLineFlags and Clawback emit the same
 * events as the asset's Stellar Asset Contract, so this one stream sees
 * freezes and clawbacks whichever path the issuer used.
 */
import { scValToNative } from "@stellar/stellar-sdk";
import { assetByContract, assets } from "../assets.js";
import { deployment } from "../config.js";
import { one, query } from "../db.js";
import { latestLedger, server } from "../stellar/chain.js";
import { jsonSafe } from "../util/json.js";
import { syncRequest } from "./redemptions.js";
import { emit, type EventType } from "./webhooks.js";

const QUEUE = deployment.contracts.redemption_queue;
const REGISTRY = deployment.contracts.control_registry;
const CURSOR = "events";

/** Token events worth an `asset.control_event` webhook. */
const CONTROL_EVENTS = new Set([
  "set_authorized",
  "clawback",
  "set_admin",
  "address_frozen",
  "tokens_frozen",
  "tokens_unfrozen",
  "role_granted",
  "role_revoked",
  "admin_transfer_completed",
  "paused",
  "unpaused",
]);

function sourceOf(contractId: string): string {
  if (contractId === QUEUE) return "queue";
  if (contractId === REGISTRY) return "registry";
  const a = assetByContract(contractId);
  return a ? `asset:${a.id}` : "unknown";
}

export async function pollEvents(): Promise<number> {
  const state = await one<{ cursor: string | null }>("select cursor from indexer_cursors where name=$1", [CURSOR]);
  const filters = [
    { type: "contract" as const, contractIds: [QUEUE, REGISTRY, ...assets.map((a) => a.contractId)] },
  ];
  let res;
  try {
    res = state?.cursor
      ? await server.getEvents({ filters, cursor: state.cursor, limit: 200 } as any)
      : await server.getEvents({ filters, startLedger: deployment.start_ledger, limit: 200 });
  } catch (err) {
    // The start ledger fell out of the RPC's retention window: start from
    // the oldest ledger it still has.
    const msg = (err as Error).message ?? "";
    if (!state?.cursor && /ledger range|startLedger/i.test(msg)) {
      const { sequence } = await latestLedger();
      res = await server.getEvents({ filters, startLedger: sequence - 100_000, limit: 200 });
    } else {
      throw err;
    }
  }

  let handled = 0;
  for (const ev of res.events) {
    const contractId = ev.contractId?.contractId() ?? "";
    const topics = ev.topic.map((t) => jsonSafe(scValToNative(t)));
    const data = jsonSafe(scValToNative(ev.value)) as any;
    const name = String(topics[0]);
    const source = sourceOf(contractId);

    const inserted = await query(
      `insert into chain_events (id, source, contract_id, name, ledger, closed_at, tx_hash, topics, data)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (id) do nothing returning id`,
      [ev.id, source, contractId, name, ev.ledger, ev.ledgerClosedAt, ev.txHash, JSON.stringify(topics), JSON.stringify(data)],
    );
    if (inserted.length === 0) continue; // already processed
    handled++;

    if (source === "queue" && name.startsWith("redemption_")) {
      const id = BigInt(data.id);
      const request = await syncRequest(id, ev.txHash, ev.ledger);
      const type = `redemption.${name.slice("redemption_".length)}` as EventType;
      await emit(type, { request, tx_hash: ev.txHash, ledger: ev.ledger, event: data }, ev.id);
    } else if (source.startsWith("asset:") && CONTROL_EVENTS.has(name)) {
      await emit(
        "asset.control_event",
        { asset: source.slice(6), contract: contractId, name, topics, data, tx_hash: ev.txHash, ledger: ev.ledger },
        ev.id,
      );
      // A change of admin or roles also gets an alert straight away; the
      // monitor will confirm it on its next snapshot.
      if (["set_admin", "role_granted", "role_revoked", "admin_transfer_completed"].includes(name)) {
        await query(
          `insert into alerts (target, kind, severity, summary, details, ledger)
           values ($1, 'control_event', 'critical', $2, $3, $4)`,
          [contractId, `${source.slice(6)}: ${name} seen on chain`, JSON.stringify({ topics, data, tx_hash: ev.txHash }), ev.ledger],
        );
      }
    }
  }

  await query(
    `insert into indexer_cursors (name, cursor, ledger, updated_at) values ($1, $2, $3, now())
     on conflict (name) do update set cursor=excluded.cursor, ledger=excluded.ledger, updated_at=now()`,
    [CURSOR, res.cursor, res.latestLedger],
  );
  return handled;
}
