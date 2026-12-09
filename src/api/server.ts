import cors from "@fastify/cors";
import Fastify from "fastify";
import { ZodError } from "zod";
import { env } from "../config.js";
import { HttpError } from "../services/redemptions.js";
import { SimulationFailed } from "../stellar/chain.js";
import { userFromRequest } from "./auth.js";
import { consoleRoutes } from "./routes/console.js";
import { publicRoutes } from "./routes/public.js";

export async function buildServer(opts: { logger?: boolean } = {}) {
  const app = Fastify({ logger: opts.logger === false ? false : { level: "info" } });
  await app.register(cors, { origin: env.CORS_ORIGINS.split(",").map((s) => s.trim()) });

  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    req.user = await userFromRequest(req);
  });

  // Bigint values (token amounts) serialize as strings.
  app.setReplySerializer((payload) =>
    JSON.stringify(payload, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
  );

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: "Invalid request", issues: err.issues });
    }
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
    if (err instanceof SimulationFailed) {
      return reply.code(422).send({ error: "The network rejected the call in simulation", detail: err.detail.split("\n").slice(0, 6).join("\n") });
    }
    req.log.error(err);
    const message = err instanceof Error ? err.message : String(err);
    return reply.code(500).send({ error: message });
  });

  await app.register(publicRoutes);
  await app.register(consoleRoutes);
  return app;
}
