/**
 * Talking to the Stellar network through Stellar RPC.
 *
 * - `invoke` calls a contract function, collecting auth-entry signatures
 *   from every party the call needs (for example the SAC admin inside a
 *   control-registry run), then submits and waits for the result.
 * - `submitClassic` sends classic operations and returns the outcome even
 *   when the transaction fails. Control tests rely on this: a frozen
 *   holder's payment *should* fail, and the failed transaction is evidence.
 * - `view` and `simulate` run a call without submitting it.
 */
import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
  authorizeEntry,
  humanizeEvents,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { deployment, network } from "../config.js";

export const server = new rpc.Server(network.rpcUrl);

export interface DecodedEvent {
  contractId: string | null;
  topics: unknown[];
  data: unknown;
}

export interface TxOutcome {
  hash: string;
  ledger: number;
  closedAt: string;
  successful: boolean;
  /** Transaction-level result, e.g. `txSuccess` or `txFailed`. */
  resultCode: string;
  /** One code per operation, e.g. `paymentSrcNotAuthorized`. */
  opResultCodes: string[];
  returnValue?: unknown;
  events: DecodedEvent[];
}

export class SimulationFailed extends Error {
  constructor(public detail: string) {
    super(`Simulation failed: ${detail}`);
  }
}

const TIMEOUT_SECS = 120;

function builder(source: string, sequence: string): TransactionBuilder {
  return new TransactionBuilder(new Account(source, sequence), {
    fee: BASE_FEE,
    networkPassphrase: network.passphrase,
  }).setTimeout(TIMEOUT_SECS);
}

/** Decodes contract events into plain JS values. */
export function decodeContractEvents(events: xdr.ContractEvent[]): DecodedEvent[] {
  return humanizeEvents(events).map((e) => ({
    contractId: e.contractId ?? null,
    topics: e.topics,
    data: e.data,
  }));
}

/**
 * Reads the result codes out of a transaction result. Each XDR union carries
 * its variant name in `type`; an operation's own result sits under
 * `<operation type>Result`, for example `tr.paymentResult.type`.
 */
function resultCodes(result: xdr.TransactionResult): { tx: string; ops: string[] } {
  const r = result.result as { type: string; results?: Array<{ type: string; tr?: any }> };
  const ops = (r.results ?? []).map((op) => {
    if (op.type !== "opInner" || !op.tr) return op.type;
    const inner = op.tr[`${op.tr.type}Result`];
    return inner?.type ?? op.tr.type;
  });
  return { tx: r.type, ops };
}

/** The address an auth entry belongs to, or null for source-account auth. */
function authEntryAddress(entry: xdr.SorobanAuthorizationEntry): string | null {
  const cred = entry.credentials;
  switch (cred.type) {
    case "sorobanCredentialsSourceAccount":
      return null;
    case "sorobanCredentialsAddress":
      return Address.fromScAddress(cred.address.address).toString();
    case "sorobanCredentialsAddressV2":
      return Address.fromScAddress(cred.addressV2.address).toString();
    default:
      throw new Error(`Unsupported auth credential type ${cred.type}`);
  }
}

/** Waits for a submitted transaction to land in a ledger. */
async function waitFor(hash: string): Promise<TxOutcome> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const res = await server.getTransaction(hash);
    if (res.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
      const codes = resultCodes(res.resultXdr);
      const events = decodeContractEvents((res.events?.contractEventsXdr ?? []).flat());
      return {
        hash,
        ledger: res.ledger,
        closedAt: new Date(res.createdAt * 1000).toISOString(),
        successful: res.status === rpc.Api.GetTransactionStatus.SUCCESS,
        resultCode: codes.tx,
        opResultCodes: codes.ops,
        returnValue:
          res.status === rpc.Api.GetTransactionStatus.SUCCESS && res.returnValue
            ? scValToNative(res.returnValue)
            : undefined,
        events,
      };
    }
    if (Date.now() > deadline) throw new Error(`Transaction ${hash} not found after 90s`);
    await new Promise((r) => setTimeout(r, 1500));
  }
}

async function submit(tx: Transaction): Promise<TxOutcome> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const sent = await server.sendTransaction(tx);
    if (sent.status === "TRY_AGAIN_LATER") {
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    if (sent.status === "ERROR") {
      const codes = sent.errorResult ? resultCodes(sent.errorResult) : { tx: "unknown", ops: [] };
      throw new Error(`Transaction rejected at submission: ${codes.tx} ${codes.ops.join(",")}`);
    }
    return waitFor(sent.hash);
  }
  throw new Error("Network kept answering TRY_AGAIN_LATER");
}

/**
 * Calls a contract function and waits for the result.
 *
 * `signers` are the extra parties whose authorization the call needs
 * besides the transaction source. Simulation tells us which addresses must
 * authorize; each of their auth entries is signed with the matching key.
 */
export async function invoke(opts: {
  contractId: string;
  method: string;
  args: xdr.ScVal[];
  source: Keypair;
  signers?: Keypair[];
}): Promise<TxOutcome> {
  const keys = [opts.source, ...(opts.signers ?? [])];
  const account = await server.getAccount(opts.source.publicKey());
  const seq = account.sequenceNumber();
  const call = new Contract(opts.contractId).call(opts.method, ...opts.args);

  const first = builder(opts.source.publicKey(), seq).addOperation(call).build();
  const sim1 = await server.simulateTransaction(first);
  if (rpc.Api.isSimulationError(sim1)) throw new SimulationFailed(sim1.error);

  // Sign every auth entry that belongs to an address (not to the source
  // account, which the transaction signature already covers).
  const entries = sim1.result?.auth ?? [];
  const needsSigning = entries.some((e) => authEntryAddress(e) !== null);
  let tx = first;
  let sim: rpc.Api.SimulateTransactionResponse = sim1;
  if (needsSigning) {
    const validUntil = sim1.latestLedger + 100;
    const signed = await Promise.all(
      entries.map(async (entry) => {
        const who = authEntryAddress(entry);
        if (who === null) return entry;
        const key = keys.find((k) => k.publicKey() === who);
        if (!key) throw new Error(`This call needs authorization from ${who}, whose key is not configured`);
        return authorizeEntry(entry, key, validUntil, network.passphrase);
      }),
    );
    const op = first.operations[0] as Operation.InvokeHostFunction;
    tx = builder(opts.source.publicKey(), seq)
      .addOperation(Operation.invokeHostFunction({ func: op.func, auth: signed }))
      .build();
    // Simulate again with the signed entries so resource estimates include
    // signature verification.
    sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new SimulationFailed(sim.error);
  }

  const ready = rpc.assembleTransaction(tx, sim).build();
  ready.sign(opts.source);
  const outcome = await submit(ready);
  if (!outcome.successful) {
    throw new Error(`${opts.method} failed on chain: ${outcome.resultCode} ${outcome.opResultCodes.join(",")} (tx ${outcome.hash})`);
  }
  return outcome;
}

/** Submits classic operations. Returns the outcome even if the tx failed. */
export async function submitClassic(
  source: Keypair,
  ops: xdr.Operation[],
  extraSigners: Keypair[] = [],
): Promise<TxOutcome> {
  const account = await server.getAccount(source.publicKey());
  const b = builder(source.publicKey(), account.sequenceNumber());
  for (const op of ops) b.addOperation(op);
  const tx = b.build();
  tx.sign(source, ...extraSigners);
  return submit(tx);
}

/** Simulates a call without submitting it. */
export async function simulate(
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  source: string = deployment.accounts.attester,
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  const tx = builder(source, "0")
    .addOperation(new Contract(contractId).call(method, ...args))
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) return { ok: false, error: sim.error };
  const retval = sim.result?.retval;
  return { ok: true, value: retval ? scValToNative(retval) : undefined };
}

/** Read-only call. Throws if the simulation fails. */
export async function view<T = unknown>(
  contractId: string,
  method: string,
  args: xdr.ScVal[] = [],
): Promise<T> {
  const r = await simulate(contractId, method, args);
  if (!r.ok) throw new SimulationFailed(r.error);
  return r.value as T;
}

export async function latestLedger(): Promise<{ sequence: number }> {
  return server.getLatestLedger();
}

export async function accountEntry(address: string): Promise<xdr.AccountEntry> {
  return server.getAccountEntry(address);
}

export async function trustline(account: string, asset: Asset): Promise<xdr.TrustLineEntry | null> {
  try {
    return await server.getTrustline(account, asset);
  } catch {
    return null;
  }
}

/** Pulls the error code out of a simulation error string, if any. */
export function contractErrorCode(error: string): number | null {
  const m = /Error\(Contract, #(\d+)\)/.exec(error);
  return m ? Number(m[1]) : null;
}

/** Stellar explorer link for a transaction. */
export function txUrl(hash: string): string {
  return `https://stellar.expert/explorer/${network.name}/tx/${hash}`;
}
