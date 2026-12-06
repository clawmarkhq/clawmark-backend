/**
 * A local webhook receiver for development: verifies the
 * Clawmark-Signature header and prints each delivery.
 *   WEBHOOK_SECRET=whsec_... npm run webhook:receive -- [port]
 */
import { createServer } from "node:http";
import { verifySignature } from "../services/webhooks.js";

const secret = process.env.WEBHOOK_SECRET;
if (!secret) throw new Error("Set WEBHOOK_SECRET to the subscription's secret");
const port = Number(process.argv[2] ?? 4339);

createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const ok = verifySignature(secret, body, String(req.headers["clawmark-signature"] ?? ""));
    const event = JSON.parse(body || "{}");
    console.log(`${new Date().toISOString()}  ${ok ? "verified" : "BAD SIGNATURE"}  ${event.type}  ${event.id}`);
    res.writeHead(ok ? 200 : 401).end();
  });
}).listen(port, "127.0.0.1", () => console.log(`Listening on http://127.0.0.1:${port}`));
