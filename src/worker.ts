/**
 * Background loops: event indexing, issuer monitoring, the overdue sweep and
 * webhook delivery. Each loop waits for its previous round to finish before
 * scheduling the next, so slow RPC calls never pile up.
 */
import { env } from "./config.js";
import { pollEvents } from "./services/indexer.js";
import { pollMonitor } from "./services/monitor.js";
import { flagOverdue } from "./services/redemptions.js";
import { deliverDue } from "./services/webhooks.js";

function loop(name: string, everyMs: number, fn: () => Promise<unknown>) {
  const tick = async () => {
    try {
      await fn();
    } catch (err) {
      console.error(`[worker:${name}] ${(err as Error).message}`);
    } finally {
      setTimeout(tick, everyMs);
    }
  };
  setTimeout(tick, 500);
}

export function startWorker() {
  loop("events", 6_000, async () => {
    // Drain: keep reading while full pages come back.
    while ((await pollEvents()) >= 200);
  });
  loop("monitor", env.POLL_INTERVAL_MS, pollMonitor);
  loop("overdue", 60_000, flagOverdue);
  loop("webhooks", 5_000, deliverDue);
}
