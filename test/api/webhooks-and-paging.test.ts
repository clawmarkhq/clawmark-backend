import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { SKIP_REASON, createTestDatabase } from "../helpers/testdb.ts";

const testDb = await createTestDatabase();
const skip = testDb ? false : SKIP_REASON;
if (testDb) process.env.DATABASE_URL = testDb.url;
const h = testDb ? await import("../helpers/app.ts") : null;
const wh = testDb ? await import("../../src/services/webhooks.ts") : null;

let app: Awaited<ReturnType<NonNullable<typeof h>["startApp"]>>;
let admin: Awaited<ReturnType<NonNullable<typeof h>["addUser"]>>;
let operator: typeof admin;

// A receiver that records what it is sent.
const received: { url: string; headers: IncomingHttpHeaders; body: string }[] = [];
const receiver = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    received.push({ url: req.url ?? "", headers: req.headers, body });
    res.writeHead(200).end();
  });
});
let receiverUrl = "";

before(async () => {
  if (!h) return;
  app = await h.startApp();
  admin = await h.addUser("admin", ["admin"]);
  operator = await h.addUser("operator", ["operator"]);
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
});

after(async () => {
  receiver.close();
  await app?.close();
  await h?.pool.end();
  await testDb?.drop();
});

const call = (method: "GET" | "POST" | "DELETE", url: string, who = admin, payload?: unknown) =>
  app.inject({ method, url, headers: who.headers, payload: payload as object });

test("creating a webhook returns the secret once and lists never show it", { skip }, async () => {
  const res = await call("POST", "/api/webhooks", admin, { url: receiverUrl, event_types: ["*"] });
  assert.equal(res.statusCode, 200);
  assert.match(res.json().secret, /^whsec_[0-9a-f]{48}$/);
  const list = JSON.stringify((await call("GET", "/api/webhooks")).json());
  assert.ok(!list.includes("whsec_"), "the list leaked a secret");
});

test("bad webhook definitions are refused", { skip }, async () => {
  assert.equal((await call("POST", "/api/webhooks", admin, { url: "not a url", event_types: ["*"] })).statusCode, 400);
  assert.equal((await call("POST", "/api/webhooks", admin, { url: receiverUrl, event_types: [] })).statusCode, 400);
  assert.equal((await call("POST", "/api/webhooks", admin, { url: receiverUrl, event_types: ["made.up"] })).statusCode, 400);
  assert.equal((await call("POST", "/api/webhooks", operator, { url: receiverUrl, event_types: ["*"] })).statusCode, 403);
});

test("after a rotation a delivery carries two signatures and either secret verifies it", { skip }, async () => {
  const created = (await call("POST", "/api/webhooks", admin, { url: `${receiverUrl}?sub=rotated`, event_types: ["control_test.completed"] })).json();
  const rotated = (await call("POST", `/api/webhooks/${created.id}/rotate-secret`)).json();

  assert.notEqual(rotated.secret, created.secret);
  const hours = (new Date(rotated.old_secret_valid_until).getTime() - Date.now()) / 3_600_000;
  assert.ok(hours > 23.9 && hours <= 24, `grace period was ${hours} hours`);

  received.length = 0;
  await wh!.emit("control_test.completed", { note: "rotation test" }, "rotation-test-1");
  await wh!.deliverDue();

  const got = received.find((r) => r.url.endsWith("sub=rotated") && JSON.parse(r.body).id === "rotation-test-1");
  assert.ok(got, "the receiver got nothing");
  const header = String(got.headers["clawmark-signature"]);
  assert.equal(header.match(/v1=/g)?.length, 2);
  assert.equal(wh!.verifySignature(rotated.secret, got.body, header), true);
  assert.equal(wh!.verifySignature(created.secret, got.body, header), true);
  assert.equal(wh!.verifySignature("whsec_other", got.body, header), false);
});

test("once the grace period is over only the new secret signs", { skip }, async () => {
  const created = (await call("POST", "/api/webhooks", admin, { url: `${receiverUrl}?sub=expired`, event_types: ["redemption.settled"] })).json();
  const rotated = (await call("POST", `/api/webhooks/${created.id}/rotate-secret`)).json();
  await h!.pool.query("update webhook_subscriptions set previous_secret_expires_at = now() - interval '1 minute' where id=$1", [created.id]);

  received.length = 0;
  await wh!.emit("redemption.settled", { note: "after grace" }, "after-grace-1");
  await wh!.deliverDue();

  const got = received.find((r) => r.url.endsWith("sub=expired") && JSON.parse(r.body).id === "after-grace-1")!;
  const header = String(got.headers["clawmark-signature"]);
  assert.equal(header.match(/v1=/g)?.length, 1);
  assert.equal(wh!.verifySignature(rotated.secret, got.body, header), true);
  assert.equal(wh!.verifySignature(created.secret, got.body, header), false);
});

test("rotating needs an admin and an active webhook", { skip }, async () => {
  assert.equal((await call("POST", "/api/webhooks/99999/rotate-secret")).statusCode, 404);
  const created = (await call("POST", "/api/webhooks", admin, { url: receiverUrl, event_types: ["*"] })).json();
  assert.equal((await call("POST", `/api/webhooks/${created.id}/rotate-secret`, operator)).statusCode, 403);
  await call("DELETE", `/api/webhooks/${created.id}`);
  assert.equal((await call("POST", `/api/webhooks/${created.id}/rotate-secret`)).statusCode, 404);
});

test("only a failed delivery can be retried, and by an admin", { skip }, async () => {
  const sub = (await call("POST", "/api/webhooks", admin, { url: receiverUrl, event_types: ["*"] })).json();
  const insert = (event: string, status: string) =>
    h!.one<{ id: string }>(
      `insert into webhook_deliveries (subscription_id, event_id, event_type, payload, status, attempts)
       values ($1, $2, 'redemption.settled', '{}', $3, 8) returning id`,
      [sub.id, event, status],
    );
  const failed = await insert("retry-failed", "failed");
  const delivered = await insert("retry-delivered", "delivered");

  assert.equal((await call("POST", `/api/webhooks/deliveries/${failed!.id}/retry`, operator)).statusCode, 403);
  assert.equal((await call("POST", `/api/webhooks/deliveries/${delivered!.id}/retry`)).statusCode, 409);

  const ok = await call("POST", `/api/webhooks/deliveries/${failed!.id}/retry`);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().status, "pending");
  const row = await h!.one("select status, attempts from webhook_deliveries where id=$1", [failed!.id]);
  assert.deepEqual([row!.status, row!.attempts], ["pending", 0]);
  assert.equal((await call("POST", `/api/webhooks/deliveries/${failed!.id}/retry`)).statusCode, 409);
});

// ---------------------------------------------------------------------------
// Cursor paging on the audit log and the event list.
// ---------------------------------------------------------------------------

test("the audit log pages newest first with no gaps or repeats", { skip }, async () => {
  for (let i = 0; i < 7; i++) await h!.pool.query("insert into audit_log (user_id, action, target) values (null, 'paging.test', $1)", [`row-${i}`]);

  const seen: string[] = [];
  let before: string | undefined;
  for (let page = 0; page < 20; page++) {
    const rows = (await call("GET", `/api/audit?limit=3${before ? `&before=${before}` : ""}`)).json() as { id: string; target: string | null }[];
    if (rows.length === 0) break;
    seen.push(...rows.map((r) => r.id));
    before = rows[rows.length - 1].id;
  }
  const ids = seen.map(Number);
  assert.equal(new Set(ids).size, ids.length, "a row appeared twice");
  assert.deepEqual(ids, [...ids].sort((a, b) => b - a), "not newest first");
  const total = Number((await h!.one<{ n: string }>("select count(*) as n from audit_log"))!.n);
  assert.equal(ids.length, total, "some rows were skipped");
});

test("paging parameters are validated", { skip }, async () => {
  assert.equal((await call("GET", "/api/audit?before=abc")).statusCode, 400);
  assert.equal((await call("GET", "/api/audit?limit=0")).statusCode, 400);
  assert.equal((await call("GET", "/api/audit?limit=201")).statusCode, 400);
  assert.equal((await call("GET", "/api/events?limit=500")).statusCode, 400);
});

test("events page by id and filter by source", { skip }, async () => {
  const ids = Array.from({ length: 5 }, (_, i) => `00262047594091315${String(20 + i)}-0000000000`);
  for (const [i, id] of ids.entries()) {
    await h!.pool.query(
      `insert into chain_events (id, source, contract_id, name, ledger, closed_at, tx_hash, topics, data)
       values ($1, $2, 'C1', 'evt', $3, now(), 'tx', '[]', '{}')`,
      [id, i % 2 ? "registry" : "queue", 100 + i],
    );
  }
  const first = (await call("GET", "/api/events?limit=2")).json() as { id: string }[];
  assert.deepEqual(first.map((e) => e.id), [ids[4], ids[3]]);
  const next = (await call("GET", `/api/events?limit=2&before=${first[1].id}`)).json() as { id: string }[];
  assert.deepEqual(next.map((e) => e.id), [ids[2], ids[1]]);
  const queueOnly = (await call("GET", "/api/events?source=queue")).json() as { source: string }[];
  assert.equal(queueOnly.length, 3);
  assert.ok(queueOnly.every((e) => e.source === "queue"));
});
