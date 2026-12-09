import assert from "node:assert/strict";
import { after, test } from "node:test";
import { SKIP_REASON, createTestDatabase } from "../helpers/testdb.ts";

const testDb = await createTestDatabase();
const skip = testDb ? false : SKIP_REASON;
if (testDb) process.env.DATABASE_URL = testDb.url;
const db = testDb ? await import("../../src/db.ts") : null;

after(async () => {
  await db?.pool.end();
  await testDb?.drop();
});

test("migrations apply to an empty database, and a second run applies nothing", { skip }, async () => {
  const first = await db!.migrate();
  assert.ok(first.includes("001_init.sql"));
  assert.ok(first.includes("002_webhook_secret_rotation.sql"));
  assert.deepEqual(await db!.migrate(), []);
});

test("the schema has the tables the services use", { skip }, async () => {
  const rows = await db!.query<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema='public'",
  );
  const names = rows.map((r) => r.table_name);
  for (const t of ["users", "audit_log", "assets", "chain_events", "redemptions", "control_tests", "alerts", "mint_burn_requests", "webhook_subscriptions", "webhook_deliveries"]) {
    assert.ok(names.includes(t), `missing table ${t}`);
  }
});

test("the database refuses a maker approving their own request", { skip }, async () => {
  await db!.query("insert into users (name, roles, token_hash) values ('m', '{maker}', 'h1')");
  await db!.query("insert into assets (id, kind, contract_id, decimals, details) values ('T','StellarAsset','C1',7,'{}')");
  await db!.query(
    "insert into mint_burn_requests (asset_id, action, target, amount, reason, maker_id) values ('T','mint','G1',1,'test',1)",
  );
  await assert.rejects(
    db!.query("update mint_burn_requests set checker_id = maker_id where id = 1"),
    /four_eyes/,
  );
});
