// Run against a local migrated catalog. All contacts and writes use temporary tables.
import assert from "node:assert/strict";
import test from "node:test";
import { pool, DATABASE_URL } from "../../server/db.mjs";
import { claimGuestAvailabilityLeads } from "../../server/orders.mjs";
import { savePausedAvailability } from "../../server/availability-pause.mjs";
import { getAnalyticsLeads, getAnalyticsLeadRows } from "../../server/analytics.mjs";

test("отложенные обращения видны в аналитике и не переходят в заказы при входе", async () => {
  assert.ok(["localhost","127.0.0.1"].includes(new URL(DATABASE_URL).hostname));
  const db = await pool.connect();
  const original = pool.query;
  try {
    await db.query("BEGIN");
    await db.query(`
      CREATE TEMP TABLE catalog_listings(id text PRIMARY KEY, source text, status text);
      INSERT INTO catalog_listings VALUES ('a','Che168','active'), ('b','Guazi','active'),
        ('c','Encar','active'), ('d','Che168','skipped'), ('e','Guazi','unavailable');
      CREATE TEMP TABLE analytics_events(listing_id text, event_name text, properties jsonb,
        excluded_single_car_visit boolean, created_at timestamptz);
      CREATE TEMP TABLE customer_accounts (LIKE public.customer_accounts);
      CREATE TEMP TABLE customer_orders (LIKE public.customer_orders INCLUDING INDEXES);
      CREATE TEMP TABLE order_drafts(id bigserial PRIMARY KEY, listing_id text, customer_name text,
        contact text, calculation jsonb, status text, created_at timestamptz DEFAULT now());
    `);
    let queue = Promise.resolve();
    pool.query = (...args) => queue = queue.then(() => db.query(...args));
    const contact = "+375290000000";
    for (const listingId of ["a","b","c","d","e","missing"]) {
      const result = await savePausedAvailability(db, {
        listingId, name:"Test", contact, account:listingId === "b",
        calculation:{ requestType:"availability_check", contactMethods:["phone"], device:"desktop" },
      });
      assert.equal(Boolean(result), ["a","b"].includes(listingId));
    }
    assert.equal(await claimGuestAvailabilityLeads(1, contact), 0);
    assert.equal((await db.query("SELECT * FROM customer_orders")).rowCount, 0);
    const { leads } = await getAnalyticsLeads();
    assert.equal(leads.length, 2);
    assert.ok(leads.every(lead => lead.availabilityPaused && lead.kind === "availability" && lead.customer.phone === contact));
    const rows = await getAnalyticsLeadRows("2000-01-01", "2100-01-01", { db });
    assert.deepEqual(rows.map(row => row.origin).sort(), ["account","site"]);
  } finally {
    pool.query = original;
    await db.query("ROLLBACK");
    db.release(true);
    await pool.end();
  }
});
