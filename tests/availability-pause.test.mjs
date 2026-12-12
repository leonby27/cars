import test from "node:test";
import assert from "node:assert/strict";
import { availabilityResult, pausedSources } from "../src/availability-policy.js";
import { createOrderDraft } from "../server/repository.mjs";
import { pool } from "../server/db.mjs";
import { createCustomerOrder, updateCustomerOrder } from "../server/orders.mjs";
import { getAnalyticsLeads } from "../server/analytics.mjs";
import { assignPartnerLead } from "../server/partners.mjs";

test("страна объявления и российский номер учитываются независимо", () => {
  for (const source of ["Che168", "Guazi", "Che168 Global", "Guazi Global"]) assert.ok(pausedSources.includes(source));
  assert.ok(!pausedSources.includes("Encar"));
  assert.equal(availabilityResult({ phone:"375290000000", paused:true }), "china-paused");
  assert.equal(availabilityResult({ phone:"79000000000", paused:true }), "russian-phone");
  assert.equal(availabilityResult({ phone:"+7 900 000 00 00" }), "russian-phone");
  assert.equal(availabilityResult({ phone:"77000000000" }), "sent");
  assert.equal(availabilityResult({ phone:"375290000000" }), "sent");
});

test("запросы из Китая уходят только в аналитику для гостя, клиента и ранее созданного заказа", async t => {
  const submitted = [];
  const original = pool.query;
  t.after(() => { pool.query = original; });
  const phone = "375290000000";
  const request = { headers:{ cookie:"navostok_session=test" } };
  const attribution = { source:"google.com", landingPath:"/catalog/geely" };
  const unexpected = [];
  pool.query = async (sql, params) => {
    if (sql.includes("FROM customer_sessions")) return { rows:[{ id:1, name:"Test", phone }] };
    if (sql.includes("SELECT listing_id, contact_name")) return { rows:[{ listing_id:"che168-test" }] };
    if (sql.startsWith("INSERT INTO order_drafts")) {
      assert.match(sql, /l.status='active' AND l.source=ANY/);
      const [listing_id, customer_name, contact, calculation, status, sources] = params;
      assert.deepEqual(sources, pausedSources);
      const id = submitted.length + 1;
      submitted.push({ id, listing_id, customer_name, contact, calculation:JSON.parse(calculation), status, created_at:new Date() });
      return { rows:[{ id, status }], rowCount:1 };
    }
    if (sql.startsWith("SELECT d.id,d.listing_id")) return { rows:submitted };
    if (sql.startsWith("SELECT o.id,o.listing_id")) return { rows:[] };
    unexpected.push(sql);
    throw Error("Unexpected operation");
  };
  const draft = await createOrderDraft({ listingId:"guazi-test", contact:phone, name:"Test",
    calculation:{ requestType:"availability_check", contactMethods:["phone"], attribution } });
  assert.equal(draft.availabilityPaused, true);
  assert.deepEqual(await createCustomerOrder(request, "che168-test", attribution), { availabilityPaused:true });
  assert.deepEqual(await updateCustomerOrder(request, 5, "request_availability_check", { comment:"Test", attribution }), { availabilityPaused:true });
  const { leads } = await getAnalyticsLeads();
  assert.equal(leads.length, 3);
  assert.equal(leads.filter(lead => lead.source === "account").length, 2);
  assert.ok(submitted.every(row => row.calculation.attribution.source === "google.com"));
  for (const lead of leads) {
    assert.equal(lead.kind, "availability");
    assert.equal(lead.availabilityPaused, true);
    assert.equal(lead.customer.phone, "+" + phone);
    assert.deepEqual(await assignPartnerLead(lead, 1), { error:"availability_paused" });
  }
  assert.deepEqual(unexpected, []);
});
