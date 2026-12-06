/**
 * Verifies a signed evidence pack:
 *   npm run evidence:verify -- <file or https URL>
 * 1. recomputes the canonical hash and checks the Ed25519 signature;
 * 2. looks up every transaction hash on the network and checks that it
 *    succeeded or failed the way the pack says.
 * Stellar RPC keeps a limited window of history (about a week on testnet);
 * older transactions are reported as "outside RPC retention".
 */
import { readFile } from "node:fs/promises";
import { rpc } from "@stellar/stellar-sdk";
import { network } from "../config.js";
import { verifyPack, type EvidencePack } from "../evidence.js";

const src = process.argv[2];
if (!src) {
  console.error("Usage: npm run evidence:verify -- <file or URL>");
  process.exit(1);
}
const text = src.startsWith("http") ? await (await fetch(src)).text() : await readFile(src, "utf8");
const pack = JSON.parse(text) as EvidencePack;

const sig = verifyPack(pack);
console.log(`hash       ${sig.hash}`);
console.log(`signer     ${pack.signature?.signer ?? "-"}`);
console.log(`signature  ${sig.ok ? "valid" : "INVALID: " + sig.reason}`);

const server = new rpc.Server(network.rpcUrl);
let bad = sig.ok ? 0 : 1;
const txs: { name: string; hash: string; successful?: boolean }[] = pack.steps
  .filter((s) => s.tx_hash)
  .map((s) => ({ name: s.name, hash: s.tx_hash!, successful: s.tx_successful }));
for (const t of txs) {
  const res = await server.getTransaction(t.hash);
  if (res.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    console.log(`  ?  ${t.name}  ${t.hash}  outside RPC retention or not found`);
    continue;
  }
  const ok = res.status === rpc.Api.GetTransactionStatus.SUCCESS;
  const matches = t.successful === undefined || t.successful === ok;
  if (!matches) bad++;
  console.log(`  ${matches ? "ok" : "MISMATCH"}  ${t.name}  ${t.hash}  ledger ${res.ledger}  ${ok ? "succeeded" : "failed"}`);
}
console.log(bad === 0 ? "Evidence pack verified." : `${bad} problem(s) found.`);
process.exit(bad === 0 ? 0 : 1);
