import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { SKIP_REASON, createTestDatabase } from "../helpers/testdb.ts";

const testDb = await createTestDatabase();
const skip = testDb ? false : SKIP_REASON;
if (testDb) process.env.DATABASE_URL = testDb.url;
const h = testDb ? await import("../helpers/app.ts") : null;

let app: Awaited<ReturnType<NonNullable<typeof h>["startApp"]>>;

const HASH = "a".repeat(64);
const pack = { schema: "clawmark.evidence.v1", note: "test fixture row, not a real run", summary: { passed: true } };

before(async () => {
  if (!h) return;
  app = await h.startApp();
  // One finished run that carries evidence, plus runs that are not finished.
  // These are rows inserted by the test, not output of a real control test.
  const insert = (status: string, hash: string | null) =>
    h.pool.query(
      `insert into control_tests (asset_id, holder, amount, status, evidence, evidence_hash)
       values ('CMUSD', 'GTESTHOLDER', 10, $1, $2, $3)`,
      [status, hash ? JSON.stringify(pack) : null, hash],
    );
  await insert("passed", HASH);
  await insert("running", null);
  await insert("error", null);
});

after(async () => {
  await app?.close();
  await h?.pool.end();
  await testDb?.drop();
});

const get = (url: string) => app.inject({ method: "GET", url });

test("public endpoints need no token", { skip }, async () => {
  for (const url of ["/public/overview", "/public/redemption-times", "/public/redemptions", "/public/control-tests"]) {
    assert.equal((await get(url)).statusCode, 200, url);
  }
});

test("the overview names the assets and carries no secrets", { skip }, async () => {
  const res = await get("/public/overview");
  const body = res.json();
  assert.deepEqual(body.assets.map((a: { id: string }) => a.id).sort(), ["CMFUND", "CMUSD"]);
  const text = res.body.toLowerCase();
  for (const word of ["secret", "token_hash", "private", "seed"]) {
    assert.ok(!text.includes(word), `overview mentions ${word}`);
  }
});

test("only finished control tests are listed publicly", { skip }, async () => {
  const items = (await get("/public/control-tests")).json().items;
  assert.equal(items.length, 1);
  assert.equal(items[0].status, "passed");
  assert.equal(items[0].evidence_hash, HASH);
  // The listing is a summary; who requested the run is not part of it.
  assert.ok(!("requested_by" in items[0]));
});

test("the control test list can be filtered by asset", { skip }, async () => {
  assert.equal((await get("/public/control-tests?asset=CMUSD")).json().items.length, 1);
  assert.equal((await get("/public/control-tests?asset=CMFUND")).json().items.length, 0);
});

test("an evidence pack is served by its hash, with or without .json", { skip }, async () => {
  for (const file of [`${HASH}.json`, HASH]) {
    const res = await get(`/public/evidence/${file}`);
    assert.equal(res.statusCode, 200, file);
    assert.deepEqual(res.json(), pack);
  }
});

test("an evidence request must be a sha256 hash", { skip }, async () => {
  for (const file of ["abc.json", `${"A".repeat(64)}.json`, `${HASH}x.json`, "..%2F..%2Fetc%2Fpasswd"]) {
    assert.equal((await get(`/public/evidence/${file}`)).statusCode, 400, file);
  }
});

test("a hash with no pack is a 404", { skip }, async () => {
  assert.equal((await get(`/public/evidence/${"b".repeat(64)}.json`)).statusCode, 404);
});

test("odd limit values do not break the recent redemptions list", { skip }, async () => {
  assert.equal((await get("/public/redemptions?limit=100000")).statusCode, 200);
  assert.equal((await get("/public/redemptions?limit=abc")).statusCode, 200);
});
