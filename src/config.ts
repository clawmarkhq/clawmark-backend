import "dotenv/config";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { z } from "zod";

const Env = z.object({
  PORT: z.coerce.number().default(4330),
  HOST: z.string().default("127.0.0.1"),
  DATABASE_URL: z.string().default("postgres://clawmark@localhost:54330/clawmark"),
  DEPLOYMENT_FILE: z.string().default("config/testnet.json"),
  STELLAR_RPC_URL: z.string().optional(),
  PUBLIC_BASE_URL: z.string().default("http://localhost:4330"),
  // Where evidence packs are published. The on-chain record points here.
  EVIDENCE_BASE_URL: z.string().optional(),
  // If set, signed evidence packs are also written to this folder.
  EVIDENCE_DIR: z.string().optional(),
  CORS_ORIGINS: z.string().default("http://localhost:3330"),
  WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  POLL_INTERVAL_MS: z.coerce.number().default(15_000),
  AUTO_FLAG_OVERDUE: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  // Testnet signing keys. See README: never put mainnet keys in this file.
  ISSUER_SECRET: z.string().optional(),
  OPERATOR_SECRET: z.string().optional(),
  ATTESTER_SECRET: z.string().optional(),
  TEST_HOLDER_SECRET: z.string().optional(),
  QUEUE_ADMIN_SECRET: z.string().optional(),
});

export const env = Env.parse(process.env);

/** Shape of config/testnet.json (copied from clawmark-contracts). */
export interface Deployment {
  network: string;
  network_passphrase: string;
  rpc_url: string;
  start_ledger: number;
  policy_base_url: string;
  contracts: { redemption_queue: string; control_registry: string };
  assets: Record<
    string,
    {
      kind: "StellarAsset" | "OzRwa";
      code?: string;
      issuer?: string;
      sac?: string;
      token?: string;
      compliance?: string;
      identity_verifier?: string;
      policy_file: string;
      policy_hash: string;
    }
  >;
  accounts: {
    queue_admin: string;
    operator: string;
    attester: string;
    holders: string[];
    control_test_holder: string;
  };
}

export const deployment: Deployment = JSON.parse(
  readFileSync(resolve(process.cwd(), env.DEPLOYMENT_FILE), "utf8"),
);

export const network = {
  name: deployment.network,
  passphrase: deployment.network_passphrase,
  rpcUrl: env.STELLAR_RPC_URL ?? deployment.rpc_url,
  isTestnet: deployment.network === "testnet",
};

export const evidenceBaseUrl =
  env.EVIDENCE_BASE_URL ?? `${env.PUBLIC_BASE_URL}/public/evidence`;

/**
 * Signing keys, by role. Each is optional: features that need a missing key
 * report that it is not configured instead of failing at startup.
 */
export type Role = "issuer" | "operator" | "attester" | "testHolder" | "queueAdmin";

const secrets: Record<Role, string | undefined> = {
  issuer: env.ISSUER_SECRET,
  operator: env.OPERATOR_SECRET,
  attester: env.ATTESTER_SECRET,
  testHolder: env.TEST_HOLDER_SECRET,
  queueAdmin: env.QUEUE_ADMIN_SECRET,
};

export function signer(role: Role): Keypair {
  const secret = secrets[role];
  if (!secret) {
    throw new Error(`No signing key configured for ${role} (set ${role.replace(/[A-Z]/g, (c) => "_" + c).toUpperCase()}_SECRET)`);
  }
  if (!network.isTestnet) {
    throw new Error("Local signing keys are only allowed on testnet");
  }
  return Keypair.fromSecret(secret);
}

export function hasSigner(role: Role): boolean {
  return Boolean(secrets[role]);
}
