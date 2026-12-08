/** Console endpoints. Every route needs a bearer token; most need a role. */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { assetById, assets } from "../../assets.js";
import { deployment, hasSigner, network, type Role } from "../../config.js";
import { audit, one, query } from "../../db.js";
import { approveRequest, createRequest, listRequests, rejectRequest } from "../../services/approvals.js";
import { startControlTest } from "../../services/controlTests.js";
import { latestSnapshots, pollMonitor } from "../../services/monitor.js";
import { HttpError, accept, redemptionTimes, reject, settle, syncRequest } from "../../services/redemptions.js";
import { EVENT_TYPES, emit, newSecret } from "../../services/webhooks.js";
import { requireRole } from "../auth.js";

const id = z.coerce.number().int().positive();
/** Cursor paging: `before` is the id of the last row the client has. */
const page = z.object({
  before: z.string().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export async function consoleRoutes(app: FastifyInstance) {
  // Every route in this plugin requires a signed-in user.
  app.addHook("preHandler", async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "Sign in with a console token" });
  });

  app.get("/api/me", async (req) => {
    const keys: Role[] = ["issuer", "operator", "attester", "testHolder", "queueAdmin"];
    return {
      user: req.user,
      network: network.name,
      signers: Object.fromEntries(keys.map((k) => [k, hasSigner(k)])),
      contracts: deployment.contracts,
      accounts: deployment.accounts,
    };
  });

  app.get("/api/overview", async () => {
    const [counts] = await query(`select
        (select count(*) from redemptions where status in ('Requested','Accepted'))::int as open_redemptions,
        (select count(*) from redemptions where status in ('Requested','Accepted') and settle_deadline < now())::int as overdue,
        (select count(*) from alerts where acknowledged_at is null)::int as open_alerts,
        (select count(*) from mint_burn_requests where status='pending')::int as pending_approvals,
        (select count(*) from control_tests where status='running')::int as running_tests`);
    const lastTests = await query(
      `select distinct on (asset_id) asset_id, id, status, finished_at, evidence_hash, registry_run_id
       from control_tests where status in ('passed','failed') order by asset_id, id desc`,
    );
    return { counts, last_control_tests: lastTests, assets: await redemptionTimes() };
  });

  app.get("/api/assets", async () => assets);

  // ----- redemptions -----
  app.get<{ Querystring: { status?: string; asset?: string } }>(
    "/api/redemptions",
    { preHandler: requireRole("operator", "viewer") },
    async (req) => {
      const contract = req.query.asset ? assetById(req.query.asset).contractId : null;
      const statuses = req.query.status ? req.query.status.split(",") : null;
      return query(
        `select r.*, c.cash_ref is not null as has_cash_ref from redemptions r
         left join redemption_cash_refs c on c.redemption_id = r.id
         where ($1::text[] is null or r.status = any($1)) and ($2::text is null or r.asset_contract=$2)
         order by r.id desc limit 200`,
        [statuses, contract],
      );
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/redemptions/:id",
    { preHandler: requireRole("operator", "viewer") },
    async (req, reply) => {
      const rid = id.parse(req.params.id);
      const r = await one("select * from redemptions where id=$1", [rid]);
      if (!r) return reply.code(404).send({ error: "Not found" });
      const events = await query(
        `select name, ledger, closed_at, tx_hash, data from chain_events
         where source='queue' and name like 'redemption_%' and (data->>'id')::bigint = $1 order by ledger`,
        [rid],
      );
      // Only operators see the plain cash reference.
      const canSeeRef = req.user!.roles.some((x) => x === "operator" || x === "admin");
      const cash = canSeeRef ? await one("select * from redemption_cash_refs where redemption_id=$1", [rid]) : null;
      return { ...r, events, cash_ref: cash };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/redemptions/:id/accept",
    { preHandler: requireRole("operator") },
    async (req) => accept(id.parse(req.params.id), req.user!.id),
  );

  app.post<{ Params: { id: string } }>(
    "/api/redemptions/:id/reject",
    { preHandler: requireRole("operator") },
    async (req) => {
      const body = z.object({ reason: z.string() }).parse(req.body);
      return reject(id.parse(req.params.id), body.reason, req.user!.id);
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/redemptions/:id/settle",
    { preHandler: requireRole("operator") },
    async (req) => {
      const body = z.object({ cash_ref: z.string(), rail: z.string() }).parse(req.body);
      return settle(id.parse(req.params.id), body.cash_ref, body.rail, req.user!.id);
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/redemptions/:id/sync",
    { preHandler: requireRole("operator") },
    async (req) => syncRequest(id.parse(req.params.id)),
  );

  // ----- control tests -----
  app.get("/api/control-tests", async () =>
    query(
      `select t.id, t.asset_id, t.holder, t.amount, t.status, t.started_at, t.finished_at, t.registry_run_id,
         t.registry_tx, t.evidence_hash, t.evidence_uri, t.evidence_attach_tx, t.error, u.name as requested_by,
         t.evidence->'summary' as summary
       from control_tests t left join users u on u.id=t.requested_by order by t.id desc limit 100`,
    ),
  );

  app.get<{ Params: { id: string } }>("/api/control-tests/:id", async (req, reply) => {
    const t = await one("select * from control_tests where id=$1", [id.parse(req.params.id)]);
    return t ?? reply.code(404).send({ error: "Not found" });
  });

  app.post("/api/control-tests", { preHandler: requireRole("operator") }, async (req) => {
    const body = z.object({ asset: z.string(), amount: z.string().regex(/^\d+(\.\d{1,7})?$/).default("1") }).parse(req.body);
    const asset = assetById(body.asset);
    const [whole, frac = ""] = body.amount.split(".");
    const amount = BigInt(whole) * 10n ** BigInt(asset.decimals) + BigInt(frac.padEnd(asset.decimals, "0") || "0");
    const running = await one("select id from control_tests where status='running' and asset_id=$1", [asset.id]);
    if (running) return { id: running.id, already_running: true };
    const testId = await startControlTest(asset.id, amount, req.user!.id);
    await audit(req.user!.id, "control_test.start", String(testId), { asset: asset.id, amount: amount.toString() });
    return { id: testId };
  });

  // ----- monitor and alerts -----
  app.get("/api/monitor", async () => latestSnapshots());

  app.post("/api/monitor/poll", { preHandler: requireRole("operator") }, async () => pollMonitor());

  app.get<{ Querystring: { open?: string } }>("/api/alerts", async (req) =>
    query(
      `select a.*, u.name as acknowledged_by_name from alerts a left join users u on u.id=a.acknowledged_by
       where ($1::boolean is not true or a.acknowledged_at is null) order by a.id desc limit 200`,
      [req.query.open === "1"],
    ),
  );

  app.post<{ Params: { id: string } }>("/api/alerts/:id/ack", { preHandler: requireRole("operator") }, async (req) => {
    const row = await one(
      "update alerts set acknowledged_by=$2, acknowledged_at=now() where id=$1 and acknowledged_at is null returning *",
      [id.parse(req.params.id), req.user!.id],
    );
    await audit(req.user!.id, "alert.ack", req.params.id);
    return row ?? { already_acknowledged: true };
  });

  // ----- mint / burn approvals -----
  app.get<{ Querystring: { status?: string } }>("/api/approvals", async (req) => listRequests(req.query.status));

  app.post("/api/approvals", { preHandler: requireRole("maker") }, async (req) => {
    const body = z
      .object({
        asset: z.string(),
        action: z.enum(["mint", "burn"]),
        target: z.string(),
        amount: z.string().regex(/^\d+$/, "amount in base units"),
        reason: z.string(),
      })
      .parse(req.body);
    return createRequest({
      makerId: req.user!.id,
      assetId: body.asset,
      action: body.action,
      target: body.target,
      amount: BigInt(body.amount),
      reason: body.reason,
    });
  });

  app.post<{ Params: { id: string } }>("/api/approvals/:id/approve", { preHandler: requireRole("checker") }, async (req) => {
    const body = z.object({ note: z.string().optional() }).parse(req.body ?? {});
    return approveRequest(id.parse(req.params.id), req.user!.id, body.note ?? null);
  });

  app.post<{ Params: { id: string } }>("/api/approvals/:id/reject", { preHandler: requireRole("checker") }, async (req) => {
    const body = z.object({ note: z.string().optional() }).parse(req.body ?? {});
    return rejectRequest(id.parse(req.params.id), req.user!.id, body.note ?? null);
  });

  // ----- webhooks -----
  app.get("/api/webhooks", { preHandler: requireRole("admin") }, async () => ({
    event_types: EVENT_TYPES,
    items: await query("select id, url, event_types, active, created_at from webhook_subscriptions order by id"),
  }));

  app.post("/api/webhooks", { preHandler: requireRole("admin") }, async (req) => {
    const body = z
      .object({ url: z.url(), event_types: z.array(z.enum([...EVENT_TYPES, "*"] as [string, ...string[]])).min(1) })
      .parse(req.body);
    const secret = newSecret();
    const row = await one(
      "insert into webhook_subscriptions (url, secret, event_types, created_by) values ($1,$2,$3,$4) returning id, url, event_types, active",
      [body.url, secret, body.event_types, req.user!.id],
    );
    await audit(req.user!.id, "webhook.create", String(row.id), { url: body.url });
    // The secret is shown once, here.
    return { ...row, secret };
  });

  app.delete<{ Params: { id: string } }>("/api/webhooks/:id", { preHandler: requireRole("admin") }, async (req) => {
    await query("update webhook_subscriptions set active=false where id=$1", [id.parse(req.params.id)]);
    await audit(req.user!.id, "webhook.disable", req.params.id);
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>("/api/webhooks/:id/deliveries", { preHandler: requireRole("admin") }, async (req) =>
    query(
      `select id, event_id, event_type, status, attempts, last_status, last_error, created_at, delivered_at
       from webhook_deliveries where subscription_id=$1 order by id desc limit 100`,
      [id.parse(req.params.id)],
    ),
  );

  // Replaces the signing secret. For 24 hours deliveries are signed with both
  // the new and the old secret, so the receiver can switch without gaps.
  // The new secret is shown once, here.
  app.post<{ Params: { id: string } }>("/api/webhooks/:id/rotate-secret", { preHandler: requireRole("admin") }, async (req, reply) => {
    const secret = newSecret();
    const row = await one(
      `update webhook_subscriptions
         set previous_secret = secret, previous_secret_expires_at = now() + interval '24 hours', secret = $2
       where id=$1 and active returning id, url, previous_secret_expires_at as old_secret_valid_until`,
      [id.parse(req.params.id), secret],
    );
    if (!row) return reply.code(404).send({ error: "No active webhook with that id" });
    await audit(req.user!.id, "webhook.rotate_secret", req.params.id);
    return { ...row, secret };
  });

  // Puts a failed delivery back in the queue, e.g. after fixing the receiver.
  app.post<{ Params: { id: string } }>("/api/webhooks/deliveries/:id/retry", { preHandler: requireRole("admin") }, async (req, reply) => {
    const row = await one(
      `update webhook_deliveries set status='pending', attempts=0, next_attempt_at=now(), last_error=null
       where id=$1 and status='failed' returning id, event_id, status`,
      [id.parse(req.params.id)],
    );
    if (!row) return reply.code(409).send({ error: "Only a failed delivery can be retried" });
    await audit(req.user!.id, "webhook.retry", req.params.id);
    return row;
  });

  app.post("/api/webhooks/test", { preHandler: requireRole("admin") }, async (req) => {
    await emit("control_test.completed", { test: true, note: "Test delivery from the Clawmark console", by: req.user!.name });
    return { queued: true };
  });

  // ----- activity and audit -----
  // Newest first. Page with ?before=<id of the last row you have>.
  // RPC event ids are fixed-width, so ordering them as text is chronological.
  app.get<{ Querystring: { source?: string; before?: string; limit?: string } }>("/api/events", async (req) => {
    const { before, limit } = page.parse(req.query);
    return query(
      `select id, source, contract_id, name, ledger, closed_at, tx_hash, topics, data from chain_events
       where ($1::text is null or source=$1) and ($2::text is null or id < $2)
       order by id desc limit $3`,
      [req.query.source ?? null, before ?? null, limit],
    );
  });

  app.get<{ Querystring: { before?: string; limit?: string } }>("/api/audit", { preHandler: requireRole("admin") }, async (req) => {
    const { before, limit } = page.parse(req.query);
    if (before !== undefined && !/^\d+$/.test(before)) throw new HttpError(400, "before must be an audit entry id");
    return query(
      `select a.*, u.name as user_name from audit_log a left join users u on u.id=a.user_id
       where ($1::bigint is null or a.id < $1) order by a.id desc limit $2`,
      [before ?? null, limit],
    );
  });

  app.get("/api/users", { preHandler: requireRole("admin") }, async () =>
    query("select id, name, roles, disabled, created_at from users order by id"),
  );
}
