// Run explicitly with node --test tests/integration/exchange-rates.test.mjs.
// Uses an isolated schema and two independent connections on local PostgreSQL.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { DATABASE_URL } from "../../server/db.mjs";
import { readRates } from "../../server/exchange-rates.mjs";
import { publishRates } from "../../scripts/lib/reprice.mjs";
import { fallbackRates, applyRates } from "../../src/exchange-rates.js";
import { estimateLandedCost } from "../../src/pricing.js";

test("PostgreSQL: publication, concurrent importer, filtering, rollback and dry run", async t => {
  assert.ok(["localhost", "127.0.0.1"].includes(new URL(DATABASE_URL).hostname));
  const schema = "rates_" + randomUUID().replaceAll("-", "");
  const writer = new pg.Client({ connectionString:DATABASE_URL });
  const reader = new pg.Client({ connectionString:DATABASE_URL });
  await writer.connect();
  await reader.connect();
  await writer.query("CREATE SCHEMA " + schema);
  t.after(async () => {
    applyRates(fallbackRates);
    await reader.end();
    await writer.query("ROLLBACK");
    await writer.query("DROP SCHEMA " + schema + " CASCADE");
    await writer.end();
  });
  for (const db of [writer, reader]) await db.query("SET search_path TO " + schema);
  await writer.query(await readFile(new URL("../../db/migrations/058_exchange_rates.sql", import.meta.url), "utf8"));
  await writer.query(`
    CREATE TABLE vehicles(id int PRIMARY KEY, model_year int, powertrain text, specifications jsonb);
    INSERT INTO vehicles VALUES (1, 2024, 'ДВС', '{"engine":"2.0"}');
    CREATE TABLE listings(id text PRIMARY KEY, vehicle_id int, source text, status text, price_cny int,
      source_payload jsonb, city text, estimated_total_usd numeric);
    INSERT INTO listings SELECT n::text, 1, 'Encar', 'active', 20000000+n*10000, '{}', NULL, 1
      FROM generate_series(1,1002) n;
    INSERT INTO listings SELECT s, 1, 'Encar', s, 20000000, '{}', NULL, 7
      FROM unnest(ARRAY['skipped','unavailable','unknown']) s;`);
  const incoming = { ...fallbackRates, rateDate:"13.12.2026", usdByn:4 };
  const unchanged = async () => {
    assert.deepEqual(await readRates(reader), fallbackRates);
    assert.equal((await reader.query("SELECT id FROM listings WHERE estimated_total_usd > 7")).rowCount, 0);
  };
  const run = options => publishRates(writer, { incoming, pauseMs:0, ...options });
  assert.equal((await run({ dry:true })).updated, 1002);
  await unchanged();
  const failSecond = { query:async (sql, params) => {
    if (sql.startsWith("UPDATE listings") && JSON.parse(params[0]).length === 2) {
      assert.equal((await writer.query("SELECT id FROM listings WHERE estimated_total_usd > 7")).rowCount, 1000);
      await unchanged();
      return writer.query("SELECT 1 / 0");
    }
    return writer.query(sql, params);
  } };
  await assert.rejects(publishRates(failSecond, { incoming, pauseMs:0 }), { code:"22012" });
  await unchanged();

  let importRead;
  const observe = { query:async (sql, params) => {
    if (sql.startsWith("UPDATE catalog_exchange_rates")) {
      await unchanged();
      importRead = readRates(reader, { lock:true });
    }
    return writer.query(sql, params);
  } };
  const result = await publishRates(observe, { incoming, pauseMs:0 });
  assert.equal(result.scanned, 1002);
  assert.equal(result.updated, 1002);
  assert.deepEqual(await importRead, incoming);
  assert.equal((await run()).scanned, 0);
  assert.equal((await run({ force:true })).updated, 0);
  assert.equal((await reader.query("SELECT id FROM listings WHERE status <> 'active' AND estimated_total_usd=7")).rowCount, 3);

  applyRates(incoming);
  const cost = n => estimateLandedCost({ source:"Encar", year:2024, type:"ДВС", engine:"2.0", chinaPrice:20000000 + n*10000 }).totalUsd;
  const limit = cost(500);
  const { rows } = await reader.query(`SELECT id, estimated_total_usd FROM listings
    WHERE status='active' AND estimated_total_usd <= $1 ORDER BY estimated_total_usd, id`, [limit]);
  assert.equal(rows.length, Array.from({ length:1002 }, (_, i) => cost(i+1)).filter(value => value <= limit).length);
  assert.ok(rows.length < 1002 && rows.length > 0);
  for (const row of rows) assert.equal(Number(row.estimated_total_usd), cost(Number(row.id)));
});
