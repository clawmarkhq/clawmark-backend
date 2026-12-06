/**
 * Issuer configuration monitor.
 *
 * Every poll it takes a snapshot of each "target" and compares it with the
 * last one stored. Any difference becomes an alert (and an
 * `issuer.config_changed` webhook). The first snapshot of a target is the
 * baseline and raises no alert.
 *
 * Targets:
 * - `account:<issuer>`  flags, thresholds, signers and home domain of a
 *                       classic asset's issuer account (read from the ledger
 *                       entry through Stellar RPC)
 * - `sac:<contract>`    the Stellar Asset Contract's admin
 * - `rwa:<contract>`    an RWA token's admin, role members, compliance and
 *                       identity-verifier contracts, and pause state
 * - `queue:<contract>`  the redemption queue's admin and published policies
 */
import { SignerKey, xdr } from "@stellar/stellar-sdk";
import { assets } from "../assets.js";
import { deployment } from "../config.js";
import { one, query } from "../db.js";
import { addr, sym } from "../stellar/args.js";
import { accountEntry, latestLedger, view } from "../stellar/chain.js";
import { jsonSafe } from "../util/json.js";
import { emit } from "./webhooks.js";

type Snapshot = Record<string, unknown>;
type Severity = "info" | "warning" | "critical";

interface Target {
  id: string;
  label: string;
  take: () => Promise<Snapshot>;
}

const ROLES = ["manager", "burner"];

async function issuerAccount(address: string): Promise<Snapshot> {
  const e = await accountEntry(address);
  const t = e.thresholds.value;
  return {
    flags: {
      auth_required: Boolean(e.flags & 0x1),
      auth_revocable: Boolean(e.flags & 0x2),
      auth_immutable: Boolean(e.flags & 0x4),
      auth_clawback_enabled: Boolean(e.flags & 0x8),
    },
    thresholds: { master_weight: t[0], low: t[1], medium: t[2], high: t[3] },
    signers: e.signers
      .map((s) => ({ key: SignerKey.encodeSignerKey(s.key), weight: s.weight }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    home_domain: e.homeDomain.toString(),
  };
}

async function rwaToken(contract: string): Promise<Snapshot> {
  const roles: Record<string, string[]> = {};
  for (const role of ROLES) {
    const count = await view<number>(contract, "get_role_member_count", [sym(role)]);
    const members: string[] = [];
    for (let i = 0; i < count; i++) {
      members.push(await view<string>(contract, "get_role_member", [sym(role), xdr.ScVal.scvU32(i)]));
    }
    roles[role] = members.sort();
  }
  return {
    admin: await view(contract, "get_admin"),
    roles,
    compliance: await view(contract, "compliance"),
    identity_verifier: await view(contract, "identity_verifier"),
    paused: await view(contract, "paused"),
  };
}

async function queue(contract: string): Promise<Snapshot> {
  const listed = await view<string[]>(contract, "assets");
  const policies: Record<string, unknown> = {};
  for (const a of listed) {
    policies[a] = jsonSafe(await view(contract, "asset_config", [addr(a)]));
  }
  return { admin: await view(contract, "admin"), assets: listed, policies };
}

export function targets(): Target[] {
  const list: Target[] = [];
  for (const a of assets) {
    if (a.kind === "StellarAsset") {
      list.push({ id: `account:${a.issuer}`, label: `${a.id} issuer account`, take: () => issuerAccount(a.issuer!) });
      list.push({ id: `sac:${a.contractId}`, label: `${a.id} Stellar Asset Contract`, take: async () => ({ admin: await view(a.contractId, "admin") }) });
    } else {
      list.push({ id: `rwa:${a.contractId}`, label: `${a.id} RWA token`, take: () => rwaToken(a.contractId) });
    }
  }
  const q = deployment.contracts.redemption_queue;
  list.push({ id: `queue:${q}`, label: "Redemption queue", take: () => queue(q) });
  return list;
}

export interface Change {
  path: string;
  before: unknown;
  after: unknown;
}

/** Lists the leaf values that differ between two snapshots. */
export function diff(before: unknown, after: unknown, path = ""): Change[] {
  const isObj = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (isObj(before) && isObj(after)) {
    const keys = new Set([...Object.keys(before as object), ...Object.keys(after as object)]);
    return [...keys].flatMap((k) =>
      diff((before as any)[k], (after as any)[k], path ? `${path}.${k}` : k),
    );
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ path, before, after }];
}

/**
 * How serious a change is. Anything that alters who controls the asset, or
 * removes the ability to freeze or claw back, is critical.
 */
export function severityOf(change: Change): Severity {
  const p = change.path;
  if (/^(signers|thresholds|admin|roles)/.test(p)) return "critical";
  if (p === "flags.auth_revocable" || p === "flags.auth_clawback_enabled") {
    return change.after === false ? "critical" : "warning";
  }
  if (p === "flags.auth_immutable") return "critical";
  if (/^(compliance|identity_verifier|paused)/.test(p)) return "critical";
  if (p.startsWith("policies")) return "warning";
  return "warning";
}

/** Takes one snapshot of every target and raises alerts for changes. */
export async function pollMonitor(): Promise<{ checked: number; alerts: number }> {
  const { sequence } = await latestLedger();
  let raised = 0;
  for (const t of targets()) {
    let snapshot: Snapshot;
    try {
      snapshot = jsonSafe(await t.take()) as Snapshot;
    } catch (err) {
      // A failed read is not a config change; log and try again next poll.
      console.error(`monitor: could not read ${t.id}: ${(err as Error).message}`);
      continue;
    }
    const last = await one<{ snapshot: Snapshot }>(
      "select snapshot from monitor_snapshots where target=$1 order by id desc limit 1",
      [t.id],
    );
    const changes = last ? diff(last.snapshot, snapshot) : [];
    if (!last || changes.length > 0) {
      await query("insert into monitor_snapshots (target, snapshot, ledger) values ($1, $2, $3)", [
        t.id,
        JSON.stringify(snapshot),
        sequence,
      ]);
    }
    if (changes.length === 0) continue;

    const order: Severity[] = ["info", "warning", "critical"];
    const severity = changes.map(severityOf).reduce((a, b) => (order.indexOf(b) > order.indexOf(a) ? b : a), "info" as Severity);
    const summary = `${t.label}: ${changes.map((c) => c.path).join(", ")} changed`;
    const alert = await one<{ id: number }>(
      `insert into alerts (target, kind, severity, summary, details, ledger)
       values ($1, 'config_changed', $2, $3, $4, $5) returning id`,
      [t.id, severity, summary, JSON.stringify({ changes }), sequence],
    );
    await emit(
      "issuer.config_changed",
      { alert_id: alert!.id, target: t.id, label: t.label, severity, changes, ledger: sequence },
      `alert:${alert!.id}`,
    );
    raised++;
  }
  return { checked: targets().length, alerts: raised };
}

/** Latest snapshot per target, for the console. */
export async function latestSnapshots() {
  const rows = await query<{ target: string; snapshot: Snapshot; ledger: number; taken_at: string }>(
    `select distinct on (target) target, snapshot, ledger, taken_at
     from monitor_snapshots order by target, id desc`,
  );
  const labels = Object.fromEntries(targets().map((t) => [t.id, t.label]));
  return rows.map((r) => ({ ...r, label: labels[r.target] ?? r.target }));
}
