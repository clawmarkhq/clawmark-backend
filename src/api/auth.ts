/**
 * Console authentication: each user has a bearer token. Only the token's
 * SHA-256 is stored, so a database leak does not leak working tokens.
 */
import { randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { one } from "../db.js";
import { sha256Hex } from "../util/json.js";

export type UserRole = "admin" | "maker" | "checker" | "operator" | "viewer";
export interface User {
  id: number;
  name: string;
  roles: UserRole[];
}

declare module "fastify" {
  interface FastifyRequest {
    user: User | null;
  }
}

export function newToken(): string {
  return `cmk_${randomBytes(24).toString("hex")}`;
}

export async function userFromRequest(req: FastifyRequest): Promise<User | null> {
  const header = req.headers.authorization ?? "";
  const m = /^Bearer\s+(cmk_[0-9a-f]{48})$/.exec(header);
  if (!m) return null;
  const row = await one<User>(
    "select id, name, roles from users where token_hash=$1 and not disabled",
    [sha256Hex(m[1])],
  );
  return row ?? null;
}

/** Route guard: the user must be signed in and hold one of `roles`. */
export function requireRole(...roles: UserRole[]) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: "Sign in with a console token" });
    const ok = req.user.roles.includes("admin") || req.user.roles.some((r) => roles.includes(r));
    if (!ok) return reply.code(403).send({ error: `Needs one of these roles: ${roles.join(", ")}` });
  };
}
