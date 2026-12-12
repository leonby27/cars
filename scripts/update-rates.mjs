import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { pool } from "../server/db.mjs";
import { checkedRates } from "../src/exchange-rates.js";
import { fetchRates } from "./lib/nbrb.mjs";
import { publishRates } from "./lib/reprice.mjs";

// Only the production timer uses this. Wait until the origin has invalidated
// its in-memory caches before evicting cached HTML/API responses. A failed
// purge can be retried even when the DB publication already succeeded.
async function syncCache(rates) {
  const marker = "/run/abcars-rates-cache.json";
  const expected = JSON.stringify(checkedRates(rates));
  const saved = await readFile(marker, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (saved === expected) return;
  for (let attempt = 0; attempt < 30; attempt++) {
    const response = await fetch(`http://127.0.0.1:${process.env.API_PORT || 8787}/api/rates`, {
      signal: AbortSignal.timeout(3000), redirect: "error",
    });
    if (response.ok && JSON.stringify(checkedRates(await response.json())) === expected) {
      await promisify(execFile)("/usr/bin/find", ["/var/cache/nginx/abcars", "-type", "f", "-delete"]);
      await writeFile(marker, expected);
      return;
    }
    await sleep(1000);
  }
  throw Error("Сервер ещё не получил опубликованные курсы");
}

const incoming = await fetchRates();
const dry = process.argv.includes("--dry");
const client = await pool.connect();
try {
  console.log("[НБРБ]", await publishRates(client, { incoming, dry }));
} finally {
  client.release();
  await pool.end();
}
if (!dry && process.argv.includes("--sync-cache")) await syncCache(incoming);
