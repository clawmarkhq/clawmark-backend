import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/** "GET /api/redemptions/{id}" style keys from the spec. */
function specRoutes(): string[] {
  const out: string[] = [];
  let path = "";
  let inPaths = false;
  for (const line of readFileSync("docs/openapi.yaml", "utf8").split("\n")) {
    if (/^paths:/.test(line)) inPaths = true;
    else if (/^\S/.test(line)) inPaths = false;
    if (!inPaths) continue;
    const p = /^  (\/\S*):\s*$/.exec(line);
    if (p) path = p[1];
    const m = /^    (get|post|put|patch|delete):\s*$/.exec(line);
    if (m) out.push(`${m[1].toUpperCase()} ${path}`);
  }
  return out.sort();
}

/** The same keys, read from the route registrations in the source. */
function codeRoutes(): string[] {
  const out: string[] = [];
  for (const file of ["src/api/routes/public.ts", "src/api/routes/console.ts"]) {
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/app\.(get|post|put|patch|delete)(?:<[^\n]*?>)?\(\s*"([^"]+)"/g)) {
      out.push(`${m[1].toUpperCase()} ${m[2].replace(/:(\w+)/g, "{$1}")}`);
    }
  }
  return out.sort();
}

test("every route in the code is in docs/openapi.yaml, and the other way round", () => {
  const spec = specRoutes();
  const code = codeRoutes();
  assert.ok(code.length > 25, `found only ${code.length} routes in the code`);
  assert.deepEqual(code.filter((r) => !spec.includes(r)), [], "routes missing from the spec");
  assert.deepEqual(spec.filter((r) => !code.includes(r)), [], "spec routes that do not exist");
});
