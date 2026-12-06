import { seedAssets } from "./assets.js";
import { env, network } from "./config.js";
import { migrate } from "./db.js";
import { buildServer } from "./api/server.js";
import { startWorker } from "./worker.js";

await migrate();
await seedAssets();
const app = await buildServer();
await app.listen({ port: env.PORT, host: env.HOST });
app.log.info(`Clawmark backend on ${network.name}, RPC ${network.rpcUrl}`);
if (env.WORKER_ENABLED) startWorker();
