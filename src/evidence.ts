/**
 * Signed evidence packs.
 *
 * A pack is a JSON document describing one control test: what was checked,
 * which transactions did it, and what the chain recorded. To sign it:
 *
 *   hash      = SHA-256( canonical JSON of the pack without `signature` )
 *   signature = Ed25519 signature over the 32 hash bytes, made with the
 *               attester's Stellar key
 *
 * Anyone can verify a pack with only the attester's public `G...` address:
 * recompute the hash, check the signature, then look up each transaction
 * hash on the network (see `npm run evidence:verify`).
 */
import { Keypair } from "@stellar/stellar-sdk";
import { canonicalJson, sha256Hex } from "./util/json.js";

export const EVIDENCE_SCHEMA = "clawmark.evidence/v1";

export interface EvidenceStep {
  name: string;
  description: string;
  expected: string;
  passed: boolean;
  /** True when the step was a simulation that was not submitted. */
  simulated: boolean;
  tx_hash?: string;
  ledger?: number;
  closed_at?: string;
  tx_successful?: boolean;
  result_code?: string;
  op_result_codes?: string[];
  error?: string;
  details?: Record<string, unknown>;
}

export interface EvidencePack {
  schema: typeof EVIDENCE_SCHEMA;
  network: string;
  network_passphrase: string;
  test_id: number;
  asset: Record<string, unknown>;
  holder: string;
  amount: string;
  started_at: string;
  finished_at: string;
  preflight: Record<string, unknown>;
  steps: EvidenceStep[];
  registry_run: Record<string, unknown> | null;
  summary: { passed: boolean; failed_steps: string[] };
  notes: string[];
  signature?: { algorithm: "ed25519-sha256"; signer: string; hash: string; value: string };
}

export function hashPack(pack: EvidencePack): string {
  const { signature: _ignored, ...unsigned } = pack;
  return sha256Hex(canonicalJson(unsigned));
}

export function signPack(pack: EvidencePack, key: Keypair): EvidencePack {
  const hash = hashPack(pack);
  const value = Buffer.from(key.sign(Buffer.from(hash, "hex"))).toString("base64");
  return {
    ...pack,
    signature: { algorithm: "ed25519-sha256", signer: key.publicKey(), hash, value },
  };
}

export function verifyPack(pack: EvidencePack): { ok: boolean; reason?: string; hash: string } {
  const hash = hashPack(pack);
  if (!pack.signature) return { ok: false, reason: "pack is not signed", hash };
  if (pack.signature.hash !== hash) return { ok: false, reason: "hash does not match contents", hash };
  try {
    const ok = Keypair.fromPublicKey(pack.signature.signer).verify(
      Buffer.from(hash, "hex"),
      Buffer.from(pack.signature.value, "base64"),
    );
    return ok ? { ok: true, hash } : { ok: false, reason: "signature does not verify", hash };
  } catch (err) {
    return { ok: false, reason: (err as Error).message, hash };
  }
}
