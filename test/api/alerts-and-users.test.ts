import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { SKIP_REASON, createTestDatabase } from "../helpers/testdb.ts";

const testDb = await createTestDatabase();
const skip = testDb ? false : SKIP_REASON;
if (testDb) process.env.DATABASE_URL = testDb.url;
const h = testDb ? await import("../helpers/app.ts") : null;

let app: Awaited<ReturnType<NonNullable<typeof h>["startApp"]>>;
let users: Record<string, Awaited<ReturnType<NonNullable<typeof h>["addUser"]>>>;
let alertIds: number[];

before(async () => {
  if (!h) return;
  app = await h.startApp();
  users = {
    admin: await h.addUser("admin", ["admin"]),
    operator: await h.addUser("operator", ["operator"]),
    viewer: await h.addUser("viewer", ["viewer"]),
  };
  // Alerts normally come from the monitor. These rows are inserted by the test.
  alertIds = [];
  for (const summary of ["first test alert", "second test alert"]) {
    const r = await h.pool.query(
      "insert into alerts (target, kind, severity, summary) values ('CMUSD', 'test', 'warning', $1) returning id",
      [summary],
    );
    alertIds.push(r.rows[0].id);
  }
});

after(async () => {
  await app?.close();
  await h?.pool.end();
  await testDb?.drop();
});

const call = (method: "GET" | "POST" | "DELETE", url: string, who: string) =>
  app.inject({ method, url, headers: users[who].headers });

test("acknowledging an alert records who did it and removes it from the open list", { skip }, async () => {
  const [first, second] = alertIds;
  const res = await call("POST", `/api/alerts/${first}/ack`, "operator");
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().acknowledged_by, users.operator.id);

  const open = (await call("GET", "/api/alerts?open=1", "viewer")).json();
  assert.deepEqual(open.map((a: { id: number }) => a.id), [second]);
  const all = (await call("GET", "/api/alerts", "viewer")).json();
  assert.equal(all.length, 2);
});

test("acknowledging twice does not overwrite the first acknowledger", { skip }, async () => {
  const [first] = alertIds;
  const again = await call("POST", `/api/alerts/${first}/ack`, "admin");
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.json(), { already_acknowledged: true });
  const row = (await call("GET", "/api/alerts", "viewer")).json().find((a: { id: number }) => a.id === first);
  assert.equal(row.acknowledged_by, users.operator.id);
});

test("a viewer cannot acknowledge an alert", { skip }, async () => {
  const res = await call("POST", `/api/alerts/${alertIds[1]}/ack`, "viewer");
  assert.equal(res.statusCode, 403);
});

test("a malformed id is a client error, not a server error", { skip }, async () => {
  for (const url of ["/api/alerts/abc/ack", "/api/alerts/0/ack", "/api/alerts/-4/ack"]) {
    const res = await call("POST", url, "operator");
    assert.ok(res.statusCode >= 400 && res.statusCode < 500, `${url} gave ${res.statusCode}`);
  }
  const t = await call("GET", "/api/control-tests/abc", "viewer");
  assert.ok(t.statusCode >= 400 && t.statusCode < 500, `control test gave ${t.statusCode}`);
});

test("an unknown control test is a 404", { skip }, async () => {
  assert.equal((await call("GET", "/api/control-tests/99999", "viewer")).statusCode, 404);
});

test("the user list shows roles but never a token or its hash", { skip }, async () => {
  const res = await call("GET", "/api/users", "admin");
  assert.equal(res.statusCode, 200);
  for (const user of res.json()) {
    assert.deepEqual(Object.keys(user).sort(), ["created_at", "disabled", "id", "name", "roles"]);
  }
  assert.ok(!res.body.includes(users.admin.token));
});

test("disabling a webhook keeps its history and stops it appearing as active", { skip }, async () => {
  const made = await app.inject({
    method: "POST",
    url: "/api/webhooks",
    headers: users.admin.headers,
    payload: { url: "http://127.0.0.1:9/hook-to-disable", event_types: ["*"] },
  });
  assert.equal(made.statusCode, 200, made.body);
  const hookId = made.json().id;

  assert.equal((await call("DELETE", `/api/webhooks/${hookId}`, "admin")).statusCode, 200);
  const list = (await call("GET", "/api/webhooks", "admin")).json();
  const row = (Array.isArray(list) ? list : list.items).find((w: { id: number }) => w.id === hookId);
  assert.ok(row, "the subscription row is kept");
  assert.equal(row.active, false);
});
