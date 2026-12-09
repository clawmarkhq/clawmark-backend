/**
 * The assets the desk manages. They come from the deployment file and are
 * mirrored into the `assets` table so other tables can reference them.
 */
import { HttpError } from "./http-error.js";
import { Asset } from "@stellar/stellar-sdk";
import { deployment } from "./config.js";
import { query } from "./db.js";

export interface ManagedAsset {
  id: string;
  kind: "StellarAsset" | "OzRwa";
  contractId: string;
  code?: string;
  issuer?: string;
  decimals: number;
  compliance?: string;
  identityVerifier?: string;
  policyFile: string;
  policyHash: string;
}

export const assets: ManagedAsset[] = Object.entries(deployment.assets).map(([id, a]) => ({
  id,
  kind: a.kind,
  contractId: (a.kind === "StellarAsset" ? a.sac : a.token)!,
  code: a.code,
  issuer: a.issuer,
  decimals: 7,
  compliance: a.compliance,
  identityVerifier: a.identity_verifier,
  policyFile: a.policy_file,
  policyHash: a.policy_hash,
}));

export function assetById(id: string): ManagedAsset {
  const a = assets.find((x) => x.id === id);
  if (!a) throw new HttpError(404, `Unknown asset ${id}`);
  return a;
}

export function assetByContract(contractId: string): ManagedAsset | undefined {
  return assets.find((x) => x.contractId === contractId);
}

/** The classic `Asset` for a StellarAsset-kind asset. */
export function classicAsset(a: ManagedAsset): Asset {
  if (a.kind !== "StellarAsset" || !a.code || !a.issuer) {
    throw new Error(`${a.id} is not a classic asset`);
  }
  return new Asset(a.code, a.issuer);
}

/** Formats base units as a decimal string, e.g. 12345000 -> "1.2345". */
export function formatAmount(base: bigint | string, decimals = 7): string {
  const n = BigInt(base);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const whole = abs / 10n ** BigInt(decimals);
  const frac = (abs % 10n ** BigInt(decimals)).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}

export async function seedAssets(): Promise<void> {
  for (const a of assets) {
    await query(
      `insert into assets (id, kind, contract_id, code, issuer, decimals, details)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (id) do update set kind = excluded.kind, contract_id = excluded.contract_id,
         code = excluded.code, issuer = excluded.issuer, details = excluded.details`,
      [
        a.id,
        a.kind,
        a.contractId,
        a.code ?? null,
        a.issuer ?? null,
        a.decimals,
        JSON.stringify({
          compliance: a.compliance,
          identity_verifier: a.identityVerifier,
          policy_file: a.policyFile,
          policy_hash: a.policyHash,
        }),
      ],
    );
  }
}
