/**
 * Creates a console user and prints their token once.
 *   npm run user:create -- <name> <role[,role...]>
 * Roles: admin, maker, checker, operator, viewer.
 */
import { newToken } from "../api/auth.js";
import { one, pool } from "../db.js";
import { sha256Hex } from "../util/json.js";

const [name, rolesArg] = process.argv.slice(2);
if (!name || !rolesArg) {
  console.error("Usage: npm run user:create -- <name> <role[,role...]>");
  process.exit(1);
}
const roles = rolesArg.split(",").map((r) => r.trim());
const token = newToken();
const row = await one("insert into users (name, roles, token_hash) values ($1, $2, $3) returning id, name, roles", [
  name,
  roles,
  sha256Hex(token),
]);
console.log(`Created user #${row.id} ${row.name} [${row.roles.join(", ")}]`);
console.log(`Token (shown once): ${token}`);
await pool.end();
