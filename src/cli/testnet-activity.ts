/**
 * Holder-side actions for exercising the queue on TESTNET with Clawmark's
 * own test holders. Everything is a real testnet transaction; the assets are
 * test assets with no value.
 *
 *   npm run testnet:activity -- request <holder#> <CMUSD|CMFUND> <amount>
 *   npm run testnet:activity -- cancel  <holder#> <request id>
 *   npm run testnet:activity -- balance <holder#>
 *
 * Holder keys come from TESTNET_HOLDER_SECRETS (comma separated, in the
 * order of `accounts.holders` in the deployment file).
 */
import "dotenv/config";
import { Keypair } from "@stellar/stellar-sdk";
import { assetById, formatAmount } from "../assets.js";
import { deployment, network } from "../config.js";
import { addr, bytes32, i128, u64 } from "../stellar/args.js";
import { invoke, view } from "../stellar/chain.js";
import { sha256Hex } from "../util/json.js";

if (!network.isTestnet) throw new Error("testnet only");
const secrets = (process.env.TESTNET_HOLDER_SECRETS ?? "").split(",").filter(Boolean);
const [cmd, holderArg, ...rest] = process.argv.slice(2);
const index = Number(holderArg) - 1;
const key = secrets[index] ? Keypair.fromSecret(secrets[index]) : null;
if (!key || key.publicKey() !== deployment.accounts.holders[index]) {
  throw new Error(`No key for holder #${holderArg} (check TESTNET_HOLDER_SECRETS)`);
}
const QUEUE = deployment.contracts.redemption_queue;

if (cmd === "request") {
  const asset = assetById(rest[0]);
  const [whole, frac = ""] = rest[1].split(".");
  const amount = BigInt(whole) * 10n ** 7n + BigInt(frac.padEnd(7, "0") || "0");
  // An opaque pointer to payout instructions the issuer would hold off
  // chain. For these test holders it is just a hash of a label.
  const payoutRef = sha256Hex(`clawmark-testnet:${key.publicKey()}:payout-instructions`);
  const o = await invoke({
    contractId: QUEUE,
    method: "request",
    args: [addr(key.publicKey()), addr(asset.contractId), i128(amount), bytes32(payoutRef)],
    source: key,
  });
  console.log(`Request #${o.returnValue} for ${formatAmount(amount)} ${asset.id}  tx ${o.hash}`);
} else if (cmd === "cancel") {
  const o = await invoke({ contractId: QUEUE, method: "cancel", args: [addr(key.publicKey()), u64(rest[0])], source: key });
  console.log(`Cancelled #${rest[0]}  tx ${o.hash}`);
} else if (cmd === "balance") {
  for (const id of ["CMUSD", "CMFUND"]) {
    const a = assetById(id);
    const b = await view<bigint>(a.contractId, "balance", [addr(key.publicKey())]);
    console.log(`${id}  ${formatAmount(b)}`);
  }
} else {
  console.error("Usage: request <holder#> <asset> <amount> | cancel <holder#> <id> | balance <holder#>");
  process.exit(1);
}
