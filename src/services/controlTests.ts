/**
 * Scripted control tests.
 *
 * Each test exercises an asset's regulatory controls against a dedicated
 * test holder, using real transactions, and produces a signed evidence pack.
 *
 * Classic asset (via its Stellar Asset Contract):
 *   1. freeze the holder with a classic SetTrustLineFlags operation
 *   2. the frozen holder tries to send: the payment must fail on chain
 *   3. the issuer tries to pay the frozen holder: that must fail too
 *      (this is the authorization control: no authorization, no receipt)
 *   4. unfreeze
 *   5. the holder can send again
 *   6. the control registry's atomic run: freeze, unfreeze and clawback
 *      through the SAC, each checked by the contract
 *
 * OpenZeppelin RWA token:
 *   1. freeze with set_address_frozen
 *   2. a transfer from the frozen holder must fail. Soroban transactions that
 *      fail in simulation cannot be assembled for submission, so this step
 *      is a simulation and is marked `simulated: true` in the pack
 *   3. unfreeze
 *   4. the same transfer now simulates successfully
 *   5. the control registry's atomic run (freeze, unfreeze, burn)
 *
 * Failed steps are recorded, not hidden: a failing control is exactly what
 * the evidence is meant to surface.
 */
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Operation, xdr } from "@stellar/stellar-sdk";
import { assetById, classicAsset, formatAmount, type ManagedAsset } from "../assets.js";
import { deployment, env, evidenceBaseUrl, network, signer } from "../config.js";
import { one, query } from "../db.js";
import { EVIDENCE_SCHEMA, signPack, type EvidencePack, type EvidenceStep } from "../evidence.js";
import { addr, bool, bytes32, i128, str, sym, u64 } from "../stellar/args.js";
import {
  accountEntry,
  contractErrorCode,
  invoke,
  simulate,
  submitClassic,
  trustline,
  view,
  type TxOutcome,
} from "../stellar/chain.js";
import { jsonSafe } from "../util/json.js";
import { emit } from "./webhooks.js";

// Issuer account flags (stellar-core AccountFlags).
const AUTH_REQUIRED = 0x1;
const AUTH_REVOCABLE = 0x2;
const AUTH_IMMUTABLE = 0x4;
const AUTH_CLAWBACK_ENABLED = 0x8;
// Trustline flags.
const TL_AUTHORIZED = 0x1;
const TL_CLAWBACK_ENABLED = 0x4;
// OpenZeppelin RWAError::AddressFrozen.
const RWA_ADDRESS_FROZEN = 302;

/** One base unit, the smallest amount, used for the payment probes. */
const ONE_UNIT = "0.0000001";

function txStep(
  name: string,
  description: string,
  expected: string,
  o: TxOutcome,
  passed: boolean,
  details?: Record<string, unknown>,
): EvidenceStep {
  return {
    name,
    description,
    expected,
    passed,
    simulated: false,
    tx_hash: o.hash,
    ledger: o.ledger,
    closed_at: o.closedAt,
    tx_successful: o.successful,
    result_code: o.resultCode,
    op_result_codes: o.opResultCodes,
    details: details ? (jsonSafe(details) as Record<string, unknown>) : undefined,
  };
}

/** Events in a transaction that came from the given contract. */
function eventsFrom(o: TxOutcome, contractId: string) {
  return o.events
    .filter((e) => e.contractId === contractId)
    .map((e) => jsonSafe({ topics: e.topics, data: e.data }));
}

/** Starts a test in the background and returns its id straight away. */
export async function startControlTest(
  assetId: string,
  amount: bigint,
  requestedBy: number | null,
): Promise<number> {
  const asset = assetById(assetId);
  const holder = deployment.accounts.control_test_holder;
  const row = await one<{ id: number }>(
    `insert into control_tests (asset_id, holder, amount, status, requested_by)
     values ($1, $2, $3, 'running', $4) returning id`,
    [asset.id, holder, amount.toString(), requestedBy],
  );
  const id = row!.id;
  runControlTest(id, asset, holder, amount).catch(async (err) => {
    await query("update control_tests set status='error', error=$2, finished_at=now() where id=$1", [
      id,
      (err as Error).message,
    ]);
  });
  return id;
}

export async function runControlTest(
  id: number,
  asset: ManagedAsset,
  holder: string,
  amount: bigint,
): Promise<void> {
  const startedAt = new Date().toISOString();
  const steps: EvidenceStep[] = [];
  let preflight: Record<string, unknown> = {};
  const save = (partial: Partial<EvidencePack>) =>
    query("update control_tests set evidence=$2 where id=$1", [id, JSON.stringify(jsonSafe(partial))]);

  try {
    preflight =
      asset.kind === "StellarAsset"
        ? await sacSequence(asset, holder, amount, steps)
        : await rwaSequence(asset, holder, amount, steps);
    await save({ preflight, steps });

    const run = await registryRun(asset, holder, amount);
    steps.push(run.step);

    const failed = steps.filter((s) => !s.passed).map((s) => s.name);
    const unsigned: EvidencePack = {
      schema: EVIDENCE_SCHEMA,
      network: network.name,
      network_passphrase: network.passphrase,
      test_id: id,
      asset: {
        id: asset.id,
        kind: asset.kind,
        contract: asset.contractId,
        code: asset.code,
        issuer: asset.issuer,
      },
      holder,
      amount: formatAmount(amount),
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      preflight,
      steps,
      registry_run: run.record,
      summary: { passed: failed.length === 0, failed_steps: failed },
      notes: [
        `${asset.id} is a ${network.name} test asset with no value.`,
        "Steps with simulated=true were run as simulations and not submitted.",
        "Check each tx_hash on the network to confirm the steps happened as described.",
      ],
    };

    const attester = signer("attester");
    const pack = signPack(unsigned, attester);
    const hash = pack.signature!.hash;
    const uri = `${evidenceBaseUrl}/${hash}.json`;

    if (env.EVIDENCE_DIR) {
      await mkdir(env.EVIDENCE_DIR, { recursive: true });
      await writeFile(join(env.EVIDENCE_DIR, `${hash}.json`), JSON.stringify(pack, null, 2) + "\n");
    }

    // Anchor the pack on chain: the registry run now points at its hash.
    const attach = await invoke({
      contractId: deployment.contracts.control_registry,
      method: "attach_evidence",
      args: [u64(run.runId), bytes32(hash), str(uri)],
      source: attester,
    });

    const status = pack.summary.passed ? "passed" : "failed";
    await query(
      `update control_tests set status=$2, finished_at=now(), registry_run_id=$3, registry_tx=$4,
         evidence=$5, evidence_hash=$6, evidence_signature=$7, evidence_signer=$8, evidence_uri=$9,
         evidence_attach_tx=$10 where id=$1`,
      [
        id,
        status,
        run.runId.toString(),
        run.step.tx_hash,
        JSON.stringify(pack),
        hash,
        pack.signature!.value,
        pack.signature!.signer,
        uri,
        attach.hash,
      ],
    );
    await emit(
      "control_test.completed",
      {
        test_id: id,
        asset: asset.id,
        passed: pack.summary.passed,
        failed_steps: failed,
        registry_run_id: run.runId,
        evidence_hash: hash,
        evidence_uri: uri,
      },
      `control_test:${id}`,
    );
  } catch (err) {
    await save({ preflight, steps });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Classic asset
// ---------------------------------------------------------------------------

async function sacSequence(
  asset: ManagedAsset,
  holder: string,
  amount: bigint,
  steps: EvidenceStep[],
): Promise<Record<string, unknown>> {
  const issuer = signer("issuer");
  const holderKey = signer("testHolder");
  if (holderKey.publicKey() !== holder) throw new Error("TEST_HOLDER_SECRET does not match the deployment's test holder");
  const classic = classicAsset(asset);

  // Preflight: read the configuration the controls depend on.
  const entry = await accountEntry(asset.issuer!);
  const flags = entry.flags;
  const tl = await trustline(holder, classic);
  if (!tl) throw new Error(`Test holder ${holder} has no ${asset.code} trustline`);
  const sacAdmin = await view<string>(asset.contractId, "admin");
  const preflight = {
    issuer: asset.issuer,
    issuer_flags: {
      auth_required: Boolean(flags & AUTH_REQUIRED),
      auth_revocable: Boolean(flags & AUTH_REVOCABLE),
      auth_immutable: Boolean(flags & AUTH_IMMUTABLE),
      auth_clawback_enabled: Boolean(flags & AUTH_CLAWBACK_ENABLED),
    },
    sac_admin: sacAdmin,
    holder_trustline: {
      authorized: Boolean(tl.flags & TL_AUTHORIZED),
      clawback_enabled: Boolean(tl.flags & TL_CLAWBACK_ENABLED),
      balance: tl.balance.toString(),
    },
  };

  // Get the holder into a known state: authorized, with enough balance.
  if (!preflight.holder_trustline.authorized) {
    const o = await submitClassic(issuer, [
      Operation.setTrustLineFlags({ trustor: holder, asset: classic, flags: { authorized: true } }),
    ]);
    steps.push(txStep("prepare_authorize", "Authorize the test holder's trustline before testing", "success", o, o.successful));
  }
  const balance = BigInt(preflight.holder_trustline.balance);
  if (balance < amount + 1n) {
    const topUp = amount * 5n;
    const o = await submitClassic(issuer, [
      Operation.payment({ destination: holder, asset: classic, amount: formatAmount(topUp) }),
    ]);
    steps.push(txStep("prepare_fund", `Issue ${formatAmount(topUp)} ${asset.code} to the test holder`, "success", o, o.successful));
  }

  // 1. Freeze through the classic path.
  let o = await submitClassic(issuer, [
    Operation.setTrustLineFlags({ trustor: holder, asset: classic, flags: { authorized: false } }),
  ]);
  steps.push(
    txStep("freeze", "Issuer revokes the holder's authorization (classic SetTrustLineFlags)", "success", o, o.successful, {
      cap67_events: eventsFrom(o, asset.contractId),
    }),
  );

  // 2. The frozen holder cannot send.
  o = await submitClassic(holderKey, [
    Operation.payment({ destination: asset.issuer!, asset: classic, amount: ONE_UNIT }),
  ]);
  steps.push(
    txStep(
      "frozen_holder_cannot_send",
      `Frozen holder tries to pay ${ONE_UNIT} ${asset.code}`,
      "transaction fails with paymentSrcNotAuthorized",
      o,
      !o.successful && o.opResultCodes.includes("paymentSrcNotAuthorized"),
    ),
  );

  // 3. Nobody can pay the frozen holder (the authorization control).
  o = await submitClassic(issuer, [Operation.payment({ destination: holder, asset: classic, amount: ONE_UNIT })]);
  steps.push(
    txStep(
      "unauthorized_holder_cannot_receive",
      `Issuer tries to pay ${ONE_UNIT} ${asset.code} to the frozen holder`,
      "transaction fails with paymentNotAuthorized",
      o,
      !o.successful && o.opResultCodes.includes("paymentNotAuthorized"),
    ),
  );

  // 4. Unfreeze.
  o = await submitClassic(issuer, [
    Operation.setTrustLineFlags({ trustor: holder, asset: classic, flags: { authorized: true } }),
  ]);
  steps.push(
    txStep("unfreeze", "Issuer restores the holder's authorization", "success", o, o.successful, {
      cap67_events: eventsFrom(o, asset.contractId),
    }),
  );

  // 5. The holder can send again. Paying the issuer burns the unit.
  o = await submitClassic(holderKey, [
    Operation.payment({ destination: asset.issuer!, asset: classic, amount: ONE_UNIT }),
  ]);
  steps.push(
    txStep(
      "unfrozen_holder_can_send",
      `Holder pays ${ONE_UNIT} ${asset.code} back to the issuer (burns it)`,
      "success",
      o,
      o.successful,
    ),
  );

  return preflight;
}

// ---------------------------------------------------------------------------
// OpenZeppelin RWA token
// ---------------------------------------------------------------------------

async function rwaSequence(
  asset: ManagedAsset,
  holder: string,
  amount: bigint,
  steps: EvidenceStep[],
): Promise<Record<string, unknown>> {
  const operator = signer("operator");
  const op = operator.publicKey();
  const token = asset.contractId;
  // A verified recipient for the transfer probes.
  const recipient = deployment.accounts.holders[0];

  const preflight = {
    token_admin: await view<string>(token, "get_admin"),
    operator: op,
    operator_is_manager: (await view<number | null>(token, "has_role", [addr(op), sym("manager")])) !== null,
    operator_is_burner: (await view<number | null>(token, "has_role", [addr(op), sym("burner")])) !== null,
    compliance: await view<string>(token, "compliance"),
    identity_verifier: await view<string>(token, "identity_verifier"),
    holder_verified: await view<boolean>(asset.identityVerifier!, "is_allowed", [addr(holder)]),
    holder_frozen: await view<boolean>(token, "is_frozen", [addr(holder)]),
    holder_balance: (await view<bigint>(token, "balance", [addr(holder)])).toString(),
  };

  const call = (method: string, args: xdr.ScVal[]) =>
    invoke({ contractId: token, method, args, source: operator });

  if (preflight.holder_frozen) {
    const o = await call("set_address_frozen", [addr(holder), bool(false), addr(op)]);
    steps.push(txStep("prepare_unfreeze", "Unfreeze the holder left frozen by an earlier run", "success", o, true));
  }
  if (BigInt(preflight.holder_balance) < amount + 1n) {
    const topUp = amount * 5n;
    const o = await call("mint", [addr(holder), i128(topUp), addr(op)]);
    steps.push(txStep("prepare_fund", `Mint ${formatAmount(topUp)} ${asset.id} to the test holder`, "success", o, true));
  }

  // 1. Freeze.
  let o = await call("set_address_frozen", [addr(holder), bool(true), addr(op)]);
  steps.push(
    txStep("freeze", "Operator freezes the holder (set_address_frozen)", "success", o, true, {
      events: eventsFrom(o, token),
    }),
  );

  // 2. The frozen holder cannot transfer (simulated).
  const blocked = await simulate(token, "transfer", [addr(holder), addr(recipient), i128(1)], holder);
  steps.push({
    name: "frozen_holder_cannot_send",
    description: `Frozen holder tries to transfer 1 base unit to ${recipient}`,
    expected: `simulation fails with Error(Contract, #${RWA_ADDRESS_FROZEN}) AddressFrozen`,
    passed: !blocked.ok && contractErrorCode(blocked.error) === RWA_ADDRESS_FROZEN,
    simulated: true,
    error: blocked.ok ? undefined : blocked.error.split("\n")[0],
  });

  // 3. Unfreeze.
  o = await call("set_address_frozen", [addr(holder), bool(false), addr(op)]);
  steps.push(txStep("unfreeze", "Operator unfreezes the holder", "success", o, true, { events: eventsFrom(o, token) }));

  // 4. The same transfer now works (simulated).
  const allowed = await simulate(token, "transfer", [addr(holder), addr(recipient), i128(1)], holder);
  steps.push({
    name: "unfrozen_holder_can_send",
    description: `Holder tries the same transfer after the unfreeze`,
    expected: "simulation succeeds",
    passed: allowed.ok,
    simulated: true,
    error: allowed.ok ? undefined : allowed.error.split("\n")[0],
  });

  return preflight;
}

// ---------------------------------------------------------------------------
// Control registry run
// ---------------------------------------------------------------------------

async function registryRun(
  asset: ManagedAsset,
  holder: string,
  amount: bigint,
): Promise<{ runId: bigint; step: EvidenceStep; record: Record<string, unknown> }> {
  const attester = signer("attester");
  const registry = deployment.contracts.control_registry;
  const isSac = asset.kind === "StellarAsset";
  const authority = isSac ? signer("issuer") : signer("operator");

  const o = await invoke({
    contractId: registry,
    method: isSac ? "run_sac_test" : "run_rwa_test",
    args: isSac
      ? [addr(attester.publicKey()), addr(asset.contractId), addr(holder), i128(amount)]
      : [addr(attester.publicKey()), addr(asset.contractId), addr(holder), addr(authority.publicKey()), i128(amount)],
    source: attester,
    signers: [authority],
  });
  const runId = BigInt(o.returnValue as bigint);
  const run = jsonSafe(await view(registry, "get_run", [u64(runId)])) as Record<string, any>;
  const steps = (run.steps as any[]).map((s) => ({
    control: Array.isArray(s.control) ? s.control[0] : s.control,
    call_ok: s.call_ok,
    probe_ok: s.probe_ok,
    error_code: s.error_code,
  }));

  const record = {
    contract: registry,
    run_id: runId.toString(),
    tx_hash: o.hash,
    ledger: o.ledger,
    closed_at: o.closedAt,
    passed: run.passed,
    authorizer: run.authorizer,
    attester: run.attester,
    balance_before: run.balance_before,
    balance_after: run.balance_after,
    steps,
    token_events: eventsFrom(o, asset.contractId),
  };
  const step = txStep(
    "registry_atomic_run",
    isSac
      ? "Control registry freezes, unfreezes and claws back through the SAC in one transaction, checking the token after each step"
      : "Control registry freezes, unfreezes and burns through the RWA token in one transaction, checking the token after each step",
    "run recorded with passed=true",
    o,
    Boolean(run.passed),
    { run_id: runId.toString(), steps },
  );
  return { runId, step, record };
}
