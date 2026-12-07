/**
 * Outgoing webhooks.
 *
 * Every delivery is a POST with a JSON body:
 *   { "id": "<event id>", "type": "redemption.settled", "created_at": "...", "data": {...} }
 * and a signature header:
 *   Clawmark-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
 * Receivers should recompute the HMAC with their subscription secret, compare
 * in constant time, and reject timestamps older than a few minutes.
 *
 * Failed deliveries are retried with exponential backoff, up to 8 attempts.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { query } from "../db.js";
import { jsonSafe } from "../util/json.js";

export const EVENT_TYPES = [
  "redemption.requested",
  "redemption.accepted",
  "redemption.settled",
  "redemption.rejected",
  "redemption.cancelled",
  "redemption.reclaimed",
  "redemption.seized",
  "redemption.overdue",
  "control_test.completed",
  "issuer.config_changed",
  "asset.control_event",
  "approval.requested",
  "approval.rejected",
  "approval.executed",
  "approval.failed",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

const MAX_ATTEMPTS = 8;

/** Wait before the next attempt: 30s, 1m, 2m, 4m, ... after attempt `attempts`. */
export function backoffSecs(attempts: number): number {
  return 30 * 2 ** (attempts - 1);
}

export function newSecret(): string {
  return `whsec_${randomBytes(24).toString("hex")}`;
}

export function signPayload(secret: string, body: string, timestamp: number): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

/** Verifies a `Clawmark-Signature` header. Exported for receivers and tests. */
export function verifySignature(
  secret: string,
  body: string,
  header: string,
  toleranceSecs = 300,
  now = Math.floor(Date.now() / 1000),
): boolean {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=", 2) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(now - t) > toleranceSecs || !parts.v1) return false;
  const expected = Buffer.from(signPayload(secret, body, t).split("v1=")[1], "hex");
  const given = Buffer.from(parts.v1, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * Queues an event for every active subscription that wants it. `eventId`
 * makes this idempotent: the same event is never queued twice for one
 * subscription (for example when the indexer re-reads a ledger range).
 */
export async function emit(type: EventType, data: unknown, eventId: string = randomUUID()): Promise<void> {
  const payload = { id: eventId, type, created_at: new Date().toISOString(), data: jsonSafe(data) };
  await query(
    `insert into webhook_deliveries (subscription_id, event_id, event_type, payload)
     select id, $1, $2, $3 from webhook_subscriptions
     where active and ($2 = any(event_types) or '*' = any(event_types))
     on conflict (subscription_id, event_id) do nothing`,
    [eventId, type, JSON.stringify(payload)],
  );
}

/** Sends every delivery that is due. Called by the worker loop. */
export async function deliverDue(): Promise<number> {
  const due = await query<{
    id: string;
    url: string;
    secret: string;
    payload: unknown;
    attempts: number;
  }>(
    `select d.id, s.url, s.secret, d.payload, d.attempts
     from webhook_deliveries d join webhook_subscriptions s on s.id = d.subscription_id
     where d.status = 'pending' and d.next_attempt_at <= now() and s.active
     order by d.id limit 25`,
  );
  for (const d of due) {
    const body = JSON.stringify(d.payload);
    let status: number | null = null;
    let error: string | null = null;
    try {
      const res = await fetch(d.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "clawmark-webhooks/0.1",
          "clawmark-signature": signPayload(d.secret, body, Math.floor(Date.now() / 1000)),
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      status = res.status;
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (err) {
      error = (err as Error).message;
    }
    const attempts = d.attempts + 1;
    if (!error) {
      await query(
        "update webhook_deliveries set status='delivered', attempts=$2, last_status=$3, last_error=null, delivered_at=now() where id=$1",
        [d.id, attempts, status],
      );
    } else {
      const giveUp = attempts >= MAX_ATTEMPTS;
      const waitSecs = backoffSecs(attempts);
      await query(
        `update webhook_deliveries set status=$2, attempts=$3, last_status=$4, last_error=$5,
           next_attempt_at = now() + make_interval(secs => $6) where id=$1`,
        [d.id, giveUp ? "failed" : "pending", attempts, status, error, waitSecs],
      );
    }
  }
  return due.length;
}
