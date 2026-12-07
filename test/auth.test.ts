import assert from "node:assert/strict";
import { test } from "node:test";
import type { FastifyReply, FastifyRequest } from "fastify";
import { newToken, requireRole, type User } from "../src/api/auth.ts";

/** Runs the guard with a fake request and reports the status it sent, if any. */
async function guard(user: User | null, ...roles: Parameters<typeof requireRole>) {
  let status: number | null = null;
  const reply = {
    code(c: number) {
      status = c;
      return this;
    },
    send() {
      return this;
    },
  } as unknown as FastifyReply;
  await requireRole(...roles)({ user } as FastifyRequest, reply);
  return status;
}

const user = (...roles: User["roles"]): User => ({ id: 1, name: "t", roles });

test("signed-out requests get 401", async () => {
  assert.equal(await guard(null, "viewer"), 401);
});

test("a user without the role gets 403", async () => {
  assert.equal(await guard(user("maker"), "checker"), 403);
  assert.equal(await guard(user("viewer"), "operator"), 403);
});

test("holding any one of the listed roles is enough", async () => {
  assert.equal(await guard(user("viewer"), "operator", "viewer"), null);
  assert.equal(await guard(user("checker"), "checker"), null);
});

test("admin passes every role check", async () => {
  assert.equal(await guard(user("admin"), "checker"), null);
  assert.equal(await guard(user("admin"), "maker"), null);
});

test("tokens have the documented shape and are not reused", () => {
  const a = newToken();
  assert.match(a, /^cmk_[0-9a-f]{48}$/);
  assert.notEqual(a, newToken());
});
