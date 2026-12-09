/**
 * Boots the API against the throwaway database and gives tests users with
 * known tokens. Import this AFTER setting process.env.DATABASE_URL.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { newToken } from "../../src/api/auth.ts";
import { buildServer } from "../../src/api/server.ts";
import { seedAssets } from "../../src/assets.ts";
import { migrate, one, pool } from "../../src/db.ts";
import { sha256Hex } from "../../src/util/json.ts";

export { Keypair, one, pool };

export interface TestUser {
  id: number;
  token: string;
  headers: { authorization: string };
}

export async function startApp() {
  await migrate();
  await seedAssets();
  return buildServer({ logger: false });
}

export async function addUser(name: string, roles: string[], disabled = false): Promise<TestUser> {
  const token = newToken();
  const row = await one<{ id: number }>(
    "insert into users (name, roles, token_hash, disabled) values ($1, $2, $3, $4) returning id",
    [name, roles, sha256Hex(token), disabled],
  );
  return { id: row!.id, token, headers: { authorization: `Bearer ${token}` } };
}
