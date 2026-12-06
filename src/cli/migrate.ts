import { seedAssets } from "../assets.js";
import { migrate, pool } from "../db.js";

const ran = await migrate();
await seedAssets();
console.log(ran.length ? `Applied: ${ran.join(", ")}` : "Schema up to date");
await pool.end();
