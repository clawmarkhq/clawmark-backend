import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { SKIP_REASON, createTestDatabase } from "../helpers/testdb.ts";

const testDb = await createTestDatabase();
const skip = testDb ? false : SKIP_REASON;
if (testDb) process.env.DATABASE_URL = testDb.url;
const h = testDb ? await import("../helpers/app.ts") : null;

let app: Awaited<ReturnType<NonNullable<typeof h>["startApp"]>>;
let users: Record<string, Awaited<ReturnType<NonNullable<typeof h>["addUser"]>>>;

before(async () => {
  if (!h) return;
  app = await h.startApp();
  users = {
    admin: await h.addUser("admin", ["admin"]),
    maker: await h.addUser("maker", ["maker"]),
    checker: await h.addUser("checker", ["checker"]),
    operator: await h.addUser("operator", ["operator"]),
    viewer: await h.addUser("viewer", ["viewer"]),
    both: await h.addUser("both", ["maker", "checker"]),
    gone: await h.addUser("gone", ["admin"], true),
  };
});

after(async () => {
  await app?.close();
  await h?.pool.end();
  await testDb?.drop();
});

const get = (url: string, who?: string) =>
  app.inject({ method: "GET", url, headers: who ? users[who].headers : {} });
const post = (url: string, who: string, payload?: unknown) =>
  app.inject({ method: "POST", url, headers: users[who].headers, payload: payload as object });

test("requests without a valid token are refused", { skip }, async () => {
  assert.equal((await get("/api/me")).statusCode, 401);
  const garbage = await app.inject({ method: "GET", url: "/api/me", headers: { authorization: "Bearer cmk_" + "0".repeat(48) } });
  assert.equal(garbage.statusCode, 401);
  const malformed = await app.inject({ method: "GET", url: "/api/me", headers: { authorization: "Bearer nope" } });
  assert.equal(malformed.statusCode, 401);
});

test("a disabled user's token stops working", { skip }, async () => {
  assert.equal((await get("/api/me", "gone")).statusCode, 401);
});

test("/api/me reports the user and roles", { skip }, async () => {
  const res = await get("/api/me", "operator");
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().user.roles, ["operator"]);
});

test("each route enforces its role", { skip }, async () => {
  const cases: [string, string, string, number][] = [
    ["GET", "/api/redemptions", "viewer", 200],
    ["GET", "/api/redemptions", "maker", 403],
    ["GET", "/api/webhooks", "operator", 403],
    ["GET", "/api/webhooks", "admin", 200],
    ["GET", "/api/audit", "checker", 403],
    ["GET", "/api/audit", "admin", 200],
    ["GET", "/api/users", "viewer", 403],
    ["GET", "/api/users", "admin", 200],
    ["POST", "/api/control-tests", "maker", 403],
    ["POST", "/api/monitor/poll", "viewer", 403],
    ["POST", "/api/redemptions/1/accept", "viewer", 403],
    ["POST", "/api/approvals", "checker", 403],
  ];
  for (const [method, url, who, want] of cases) {
    const res = await app.inject({ method: method as "GET" | "POST", url, headers: users[who].headers, payload: method === "POST" ? {} : undefined });
    // Allowed calls may fail for other reasons later; what matters here is
    // that the role check itself did not refuse them.
    if (want === 200) assert.notEqual([401, 403].includes(res.statusCode), true, `${who} ${method} ${url} was refused`);
    else assert.equal(res.statusCode, want, `${who} ${method} ${url}`);
  }
});

test("alerts and approvals can be read by any signed-in user", { skip }, async () => {
  for (const who of ["viewer", "maker", "checker"]) {
    assert.equal((await get("/api/alerts", who)).statusCode, 200);
    assert.equal((await get("/api/approvals", who)).statusCode, 200);
  }
});

// ---------------------------------------------------------------------------
// Maker-checker. Nothing here reaches the chain: every case ends before the
// backend would sign a transaction.
// ---------------------------------------------------------------------------

const target = () => h!.Keypair.random().publicKey();
const request = (over: Record<string, unknown> = {}) => ({
  asset: "CMUSD", action: "mint", target: target(), amount: "10000000", reason: "four-eyes test", ...over,
});

test("a maker files a request and it waits as pending", { skip }, async () => {
  const res = await post("/api/approvals", "maker", request());
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().status, "pending");
  assert.equal(res.json().checker_id, null);
});

test("bad requests are refused with 400", { skip }, async () => {
  for (const bad of [
    request({ target: "not-an-address" }),
    request({ amount: "0" }),
    request({ amount: "1.5" }),
    request({ reason: "x" }),
    request({ action: "steal" }),
  ]) {
    const res = await post("/api/approvals", "maker", bad);
    assert.equal(res.statusCode, 400, JSON.stringify(bad));
  }
});

test("an unknown asset is a 404, not a server error", { skip }, async () => {
  const res = await post("/api/approvals", "maker", request({ asset: "NOPE" }));
  assert.equal(res.statusCode, 404);
  assert.match(res.json().error, /Unknown asset NOPE/);
  assert.equal((await get("/api/redemptions?asset=NOPE", "viewer")).statusCode, 404);
  assert.equal((await post("/api/control-tests", "operator", { asset: "NOPE" })).statusCode, 404);
});

test("a maker cannot approve or reject their own request, even holding the checker role", { skip }, async () => {
  const made = (await post("/api/approvals", "both", request())).json();
  for (const action of ["approve", "reject"]) {
    const res = await post(`/api/approvals/${made.id}/${action}`, "both", {});
    assert.equal(res.statusCode, 403, action);
    assert.match(res.json().error, /maker/);
  }
  const row = await h!.one("select status, checker_id from mint_burn_requests where id=$1", [made.id]);
  assert.equal(row!.status, "pending");
  assert.equal(row!.checker_id, null);
});

test("a user without the checker role cannot decide", { skip }, async () => {
  const made = (await post("/api/approvals", "maker", request())).json();
  assert.equal((await post(`/api/approvals/${made.id}/approve`, "operator", {})).statusCode, 403);
  assert.equal((await post(`/api/approvals/${made.id}/reject`, "maker", {})).statusCode, 403);
});

test("a checker rejects, the decision is recorded and cannot be repeated", { skip }, async () => {
  const made = (await post("/api/approvals", "maker", request())).json();
  const res = await post(`/api/approvals/${made.id}/reject`, "checker", { note: "not needed" });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().status, "rejected");
  assert.equal(res.json().checker_id, users.checker.id);
  assert.equal(res.json().decision_note, "not needed");

  const again = await post(`/api/approvals/${made.id}/reject`, "checker", {});
  assert.equal(again.statusCode, 409);
  const approve = await post(`/api/approvals/${made.id}/approve`, "checker", {});
  assert.equal(approve.statusCode, 409);
});

test("filing and deciding are written to the audit log", { skip }, async () => {
  const made = (await post("/api/approvals", "maker", request())).json();
  await post(`/api/approvals/${made.id}/reject`, "checker", {});
  const rows = (await get("/api/audit?limit=200", "admin")).json() as { action: string; target: string; user_name: string }[];
  const mine = rows.filter((r) => r.target === String(made.id));
  assert.deepEqual(mine.map((r) => [r.action, r.user_name]).sort(), [["approval.create", "maker"], ["approval.reject", "checker"]]);
});

test("the list can be filtered by status", { skip }, async () => {
  const pending = (await get("/api/approvals?status=pending", "viewer")).json() as { status: string }[];
  assert.ok(pending.length > 0);
  assert.ok(pending.every((r) => r.status === "pending"));
});
