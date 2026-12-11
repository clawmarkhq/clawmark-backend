import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { SKIP_REASON, createTestDatabase } from "../helpers/testdb.ts";

const testDb = await createTestDatabase();
const skip = testDb ? false : SKIP_REASON;
if (testDb) process.env.DATABASE_URL = testDb.url;
const h = testDb ? await import("../helpers/app.ts") : null;
const { assets } = testDb ? await import("../../src/assets.ts") : { assets: [] };

let app: Awaited<ReturnType<NonNullable<typeof h>["startApp"]>>;

const usd = assets.find((a) => a.id === "CMUSD")?.contractId;
const fund = assets.find((a) => a.id === "CMFUND")?.contractId;
const PRIVATE_PAYOUT_REF = "d".repeat(64);

// Rows inserted by the test to stand in for the mirror of on-chain requests.
// `settled` ones close `closeAfter` seconds after they were requested.
async function insert(id: number, contract: string, status: string, hoursAgo: number, closeAfter?: number) {
  await h!.pool.query(
    `insert into redemptions (id, asset_contract, holder, amount, payout_ref, status,
       requested_at, ack_deadline, settle_deadline, closed_at, rail, cash_ref_hash)
     values ($1, $2, 'GTESTHOLDER', 1000, $3, $4,
       now() - make_interval(hours => $5), now() + interval '1 hour', now() + interval '1 day',
       case when $6::int is null then null else now() - make_interval(hours => $5) + make_interval(secs => $6::int) end,
       'wire', $7)`,
    [id, contract, PRIVATE_PAYOUT_REF, status, hoursAgo, closeAfter ?? null, closeAfter ? "e".repeat(64) : null],
  );
}

before(async () => {
  if (!h) return;
  app = await h.startApp();
  await insert(1, usd!, "Settled", 10, 600);
  await insert(2, usd!, "Settled", 5, 1800);
  await insert(3, fund!, "Settled", 3, 90);
  await insert(4, usd!, "Requested", 1);
  await insert(5, usd!, "Rejected", 2, 60);
});

after(async () => {
  await app?.close();
  await h?.pool.end();
  await testDb?.drop();
});

const list = async (query = "") =>
  (await app.inject({ method: "GET", url: `/public/redemptions${query}` })).json().items as Array<Record<string, any>>;

test("only settled redemptions are public, newest first", { skip }, async () => {
  const items = await list();
  assert.deepEqual(items.map((i) => Number(i.id)), [3, 2, 1]);
});

test("the time to settle is computed from the request and the close", { skip }, async () => {
  const byId = Object.fromEntries((await list()).map((i) => [Number(i.id), i]));
  assert.equal(Number(byId[1].settle_secs), 600);
  assert.equal(Number(byId[2].settle_secs), 1800);
  assert.equal(Number(byId[3].settle_secs), 90);
});

test("the list can be limited and filtered by asset", { skip }, async () => {
  assert.equal((await list("?limit=2")).length, 2);
  assert.deepEqual((await list("?asset=CMFUND")).map((i) => Number(i.id)), [3]);
  assert.deepEqual((await list("?asset=CMUSD")).map((i) => Number(i.id)), [2, 1]);
});

test("an unknown asset is a 404, not an unfiltered list", { skip }, async () => {
  const res = await app.inject({ method: "GET", url: "/public/redemptions?asset=NOPE" });
  assert.equal(res.statusCode, 404);
});

test("the holder's payout reference never appears in public output", { skip }, async () => {
  const res = await app.inject({ method: "GET", url: "/public/redemptions?limit=100" });
  assert.ok(!res.body.includes(PRIVATE_PAYOUT_REF));
  for (const item of res.json().items) assert.ok(!("payout_ref" in item));
});
