import { createHash } from "node:crypto";

/**
 * Converts values that JSON cannot hold (bigint, Buffer, Uint8Array) into
 * strings, recursively. Token amounts come back from the chain as bigint.
 */
export function jsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value instanceof Map) {
    return Object.fromEntries([...value.entries()].map(([k, v]) => [String(k), jsonSafe(v)]));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, jsonSafe(v)]));
  }
  return value;
}

/**
 * Canonical JSON: object keys sorted at every level, no whitespace. Two
 * parties that canonicalize the same data get the same bytes, so they get
 * the same hash. Used for evidence packs.
 */
export function canonicalJson(value: unknown): string {
  const v = jsonSafe(value);
  return serialize(v);
}

function serialize(v: unknown): string {
  if (v === undefined) return "null"; // same as JSON.stringify inside an array
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(serialize).join(",")}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${serialize(val)}`).join(",")}}`;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}
