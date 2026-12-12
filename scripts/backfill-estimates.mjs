// Manual recalculation after a pricing rule change, using the published rates.
import { pool } from "../server/db.mjs";
import { publishRates } from "./lib/reprice.mjs";

const client = await pool.connect();
try {
  console.log("[prices]", await publishRates(client, { force: true, dry: process.argv.includes("--dry") }));
} finally {
  client.release();
  await pool.end();
}
