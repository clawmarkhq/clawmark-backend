/**
 * Public, read-only endpoints. They serve what is already public on chain,
 * plus the signed evidence packs. Private data (cash references, alerts,
 * approvals) is never served here.
 */
import type { FastifyInstance } from "fastify";
import { assets } from "../../assets.js";
import { deployment, network } from "../../config.js";
import { one, query } from "../../db.js";
import { latestLedger } from "../../stellar/chain.js";
import { recentSettled, redemptionTimes } from "../../services/redemptions.js";

export async function publicRoutes(app: FastifyInstance) {
  app.get("/health", async () => {
    const { sequence } = await latestLedger();
    return { ok: true, network: network.name, latest_ledger: sequence };
  });

  app.get("/public/overview", async () => ({
    network: network.name,
    testnet: network.isTestnet,
    contracts: deployment.contracts,
    assets: assets.map((a) => ({
      id: a.id,
      kind: a.kind,
      contract: a.contractId,
      code: a.code,
      issuer: a.issuer,
      test_asset: network.isTestnet,
    })),
  }));

  app.get("/public/redemption-times", async () => ({
    network: network.name,
    generated_at: new Date().toISOString(),
    assets: await redemptionTimes(),
  }));

  app.get<{ Querystring: { asset?: string; limit?: string } }>("/public/redemptions", async (req, reply) => {
    // An asset we do not manage is an error, not "no filter": silently
    // returning every asset's redemptions would answer a different question.
    const known = req.query.asset ? assets.find((a) => a.id === req.query.asset) : undefined;
    if (req.query.asset && !known) return reply.code(404).send({ error: `Unknown asset ${req.query.asset}` });
    const contract = known?.contractId;
    const limit = Math.min(Number(req.query.limit ?? 20) || 20, 100);
    return { items: await recentSettled(contract, limit) };
  });

  app.get<{ Querystring: { asset?: string } }>("/public/control-tests", async (req) => ({
    items: await query(
      `select id, asset_id, holder, amount, status, started_at, finished_at, registry_run_id, registry_tx,
          evidence_hash, evidence_uri, evidence_signer, evidence_attach_tx,
          evidence->'summary' as summary
       from control_tests where status in ('passed','failed') and ($1::text is null or asset_id=$1)
       order by id desc limit 50`,
      [req.query.asset ?? null],
    ),
  }));

  app.get<{ Params: { file: string } }>("/public/evidence/:file", async (req, reply) => {
    const hash = req.params.file.replace(/\.json$/, "");
    if (!/^[0-9a-f]{64}$/.test(hash)) return reply.code(400).send({ error: "Expected <sha256>.json" });
    const row = await one("select evidence from control_tests where evidence_hash=$1", [hash]);
    if (!row) return reply.code(404).send({ error: "No evidence pack with that hash" });
    return row.evidence;
  });
}
