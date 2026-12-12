import { pool } from "./db.mjs";
import { getSessionAccount } from "./auth.mjs";
import { pausedSources } from "../src/availability-policy.js";
import { savePausedAvailability } from "./availability-pause.mjs";
import { notifyLead } from "./lead-notify.mjs";
import { deviceKindFromHeaders, devicePlatformFromHeaders } from "./analytics.mjs";
import { normalizeLeadAttribution } from "../src/lead-attribution.js";

const orderSelect = `SELECT o.id,o.listing_id,o.availability_status,o.availability_comment,o.availability_requested_at,o.availability_confirmed_at,
  o.contact_name,o.contact_phone,o.contact_methods,o.contact_saved_at,o.contact_consent_at,
  o.inspection_status,o.contract_status,o.payment_status,
  o.contract_confirmed_at,o.invoice_requested_at,o.created_at,o.updated_at,
  l.source,l.title,l.estimated_total_usd,l.mileage_km,l.city,
  v.brand,v.model,v.model_year,v.powertrain,v.drivetrain,v.battery_kwh,v.electric_range_km,
  (SELECT m.url FROM listing_media m WHERE m.listing_id=o.listing_id ORDER BY m.position LIMIT 1) AS image
  FROM customer_orders o
  JOIN catalog_listings l ON l.id=o.listing_id
  JOIN vehicles v ON v.id=l.vehicle_id`;

const orderNumber = (row) => {
  const year = new Date(row.created_at).getUTCFullYear();
  return `EV-${year}-${String(row.id).padStart(6, "0")}`;
};

export function rowToCustomerOrder(row) {
  return {
    id:Number(row.id),
    orderNumber:orderNumber(row),
    listingId:row.listing_id,
    availabilityStatus:row.availability_status,
    availabilityPaused:row.availability_status === "decision" && pausedSources.includes(row.source),
    availabilityComment:row.availability_comment || "",
    availabilityRequestedAt:row.availability_requested_at,
    availabilityConfirmedAt:row.availability_confirmed_at,
    contactName:row.contact_name || "",
    contactPhone:row.contact_phone || "",
    contactMethods:Array.isArray(row.contact_methods) ? row.contact_methods : [],
    contactSavedAt:row.contact_saved_at,
    contactConsentAt:row.contact_consent_at,
    inspectionStatus:row.inspection_status,
    contractStatus:row.contract_status,
    paymentStatus:row.payment_status,
    contractConfirmedAt:row.contract_confirmed_at,
    invoiceRequestedAt:row.invoice_requested_at,
    createdAt:row.created_at,
    updatedAt:row.updated_at,
    car:{
      id:row.listing_id,
      title:row.title,
      brand:row.brand,
      model:row.model,
      year:row.model_year,
      type:row.powertrain,
      mileage:Number(row.mileage_km) || 0,
      city:row.city,
      drive:row.drivetrain,
      battery:Number(row.battery_kwh) || null,
      range:Number(row.electric_range_km) || null,
      image:row.image,
      estimatedTotalUsd:Number(row.estimated_total_usd) || null,
    },
  };
}

async function getOrder(customerId, orderId) {
  const result = await pool.query(`${orderSelect} WHERE o.customer_id=$1 AND o.id=$2`, [customerId,orderId]);
  return result.rows[0] ? rowToCustomerOrder(result.rows[0]) : null;
}

export async function listCustomerOrders(request) {
  const account = await getSessionAccount(request);
  if (!account) return { error:"unauthorized" };
  const result = await pool.query(`${orderSelect} WHERE o.customer_id=$1 ORDER BY o.updated_at DESC`, [account.id]);
  return { orders:result.rows.map(rowToCustomerOrder) };
}

async function pausedAccountRequest(request, account, listingId, attribution, comment = "", order = {}) {
  const saved = await savePausedAvailability(pool, {
    listingId, account:true, name:order.contact_name || account.name, contact:order.contact_phone || account.phone,
    calculation:{
      requestType:"availability_check", preferences:comment, contactMethods:order.contact_methods || ["phone"],
      device:deviceKindFromHeaders(request.headers) || null, platform:devicePlatformFromHeaders(request.headers) || null,
      attribution:normalizeLeadAttribution(attribution),
    },
  });
  return Boolean(saved);
}

export async function createCustomerOrder(request, listingId, attribution = null) {
  const account = await getSessionAccount(request);
  if (!account) return { error:"unauthorized" };
  if (await pausedAccountRequest(request, account, listingId, attribution)) return { availabilityPaused:true };
  const listing = await pool.query("SELECT 1 FROM catalog_listings WHERE id=$1 AND status='active'", [listingId]);
  if (!listing.rowCount) return { error:"listing_not_found" };
  // Устройство заявки — для раздела «Заявки»; у уже заведённой машины не меняем.
  const result = await pool.query(
    `INSERT INTO customer_orders (customer_id,listing_id,device,platform,lead_attribution) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (customer_id,listing_id) DO UPDATE SET updated_at=now(),
       device=COALESCE(customer_orders.device,EXCLUDED.device),platform=COALESCE(customer_orders.platform,EXCLUDED.platform)
     RETURNING id`,
    [account.id,listingId,deviceKindFromHeaders(request.headers) || null,devicePlatformFromHeaders(request.headers) || null,normalizeLeadAttribution(attribution)],
  );
  return { order:await getOrder(account.id, result.rows[0].id) };
}

// Гость оставил заявку с карточки, а потом завёл кабинет или вошёл в него с тем же
// телефоном. Без переноса кабинет пуст, кнопка карточки снова зовёт «Уточнить
// актуальность», и человек отправляет ту же машину второй раз — так 26.09.2026
// задвоилась заявка на Lynk & Co 900. Заявка становится заказом с уже отправленным
// запросом и исчезает из форм, чтобы в «Заявках» и счётчиках она была одна. В
// телеграм второй раз не пишем: менеджер получил её, когда гость её оставил.
const GUEST_LEAD_CLAIM_DAYS = 30;

export async function claimGuestAvailabilityLeads(customerId, phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (!customerId || digits.length < 11) return 0;
  const result = await pool.query(
    `WITH guest AS (
        SELECT d.id,d.listing_id,d.customer_name,d.contact,d.created_at,
          nullif(d.calculation->>'device','') AS device,nullif(d.calculation->>'platform','') AS platform,d.calculation->'attribution' AS lead_attribution
        FROM order_drafts d
        JOIN catalog_listings l ON l.id=d.listing_id
        WHERE d.calculation->>'requestType'='availability_check'
          AND d.status NOT IN ('paused_site','paused_account')
          AND regexp_replace(d.contact,'\\D','','g')=$2
          AND d.created_at > now() - ($3 * interval '1 day')
      ), latest AS (
        SELECT DISTINCT ON (listing_id) * FROM guest ORDER BY listing_id, created_at DESC
      ), claimed AS (
        INSERT INTO customer_orders (customer_id,listing_id,availability_status,availability_requested_at,
          contact_name,contact_phone,contact_methods,contact_saved_at,contact_consent_at,created_at,updated_at,device,platform,lead_attribution)
        SELECT $1,listing_id,'requested',created_at,
          CASE WHEN char_length(customer_name) BETWEEN 2 AND 80 THEN customer_name END,
          contact,ARRAY['phone'],created_at,created_at,created_at,now(),device,platform,lead_attribution
        FROM latest
        ON CONFLICT (customer_id,listing_id) DO UPDATE
          SET availability_status='requested',availability_requested_at=EXCLUDED.availability_requested_at,lead_attribution=EXCLUDED.lead_attribution,updated_at=now()
          WHERE customer_orders.availability_status='decision'
        RETURNING listing_id
      )
      DELETE FROM order_drafts WHERE id IN (SELECT id FROM guest) RETURNING id`,
    [customerId, digits, GUEST_LEAD_CLAIM_DAYS],
  );
  return result.rowCount;
}

const actionUpdates = {
  order_inspection:{
    where:"availability_status='confirmed' AND inspection_status='decision'",
    set:"inspection_status='requested'",
  },
  skip_inspection:{
    where:"availability_status='confirmed' AND inspection_status='decision'",
    set:"inspection_status='skipped',contract_status='available'",
  },
  confirm_contract:{
    where:"contract_status='available'",
    set:"contract_status='confirmed',payment_status='available',contract_confirmed_at=now()",
  },
  request_invoice:{
    where:"payment_status='available'",
    set:"payment_status='invoice_requested',invoice_requested_at=now()",
  },
};

export async function updateCustomerOrder(request, orderId, action, values = {}) {
  const account = await getSessionAccount(request);
  if (!account) return { error:"unauthorized" };
  if (action === "save_order_contact") {
    const contactName = String(values.contactName || "").trim();
    const phoneDigits = String(values.contactPhone || "").replace(/\D/g, "");
    const requestedMethods = Array.isArray(values.contactMethods) ? values.contactMethods : [];
    const contactMethods = [...new Set(requestedMethods)];
    if (contactName.length < 2 || contactName.length > 80 || phoneDigits.length < 11 || phoneDigits.length > 15) return { error:"invalid_order_contact" };
    if (!contactMethods.length || contactMethods.length !== requestedMethods.length || contactMethods.some((value) => !["phone","viber","telegram"].includes(value))) return { error:"invalid_contact_methods" };
    if (values.consent !== true) return { error:"contact_consent_required" };
    const result = await pool.query(
      `UPDATE customer_orders
        SET contact_name=$3,contact_phone=$4,contact_methods=$5,contact_saved_at=now(),contact_consent_at=now(),updated_at=now()
        WHERE id=$1 AND customer_id=$2
        RETURNING id`,
      [orderId,account.id,contactName,`+${phoneDigits}`,contactMethods],
    );
    if (!result.rowCount) return { error:"order_not_found" };
    return { order:await getOrder(account.id, orderId) };
  }
  if (action === "request_availability_check") {
    const comment = String(values.comment || "").trim();
    if (comment.length > 600) return { error:"invalid_availability_comment" };
    const { rows:[pending] } = await pool.query(
      `SELECT listing_id, contact_name, contact_phone, contact_methods FROM customer_orders
       WHERE id=$1 AND customer_id=$2 AND availability_status='decision'`, [orderId,account.id]);
    if (pending && await pausedAccountRequest(request, account, pending.listing_id, values.attribution, comment, pending)) {
      return { availabilityPaused:true };
    }
    const result = await pool.query(
      `UPDATE customer_orders
        SET availability_status='requested',availability_comment=$3,availability_requested_at=now(),lead_attribution=coalesce($4,lead_attribution),updated_at=now()
        WHERE id=$1 AND customer_id=$2 AND availability_status='decision'
          AND EXISTS (SELECT 1 FROM catalog_listings l WHERE l.id=customer_orders.listing_id AND l.status='active')
        RETURNING id`,
      [orderId,account.id,comment || null,normalizeLeadAttribution(values.attribution)],
    );
    if (!result.rowCount) {
      const existing = await getOrder(account.id, orderId);
      return existing ? { error:"order_action_unavailable", order:existing } : { error:"order_not_found" };
    }
    const order = await getOrder(account.id, orderId);
    // Заявка из кабинета уходит в телеграм тем же сообщением, что и заявка с формы:
    // менеджеру всё равно, откуда её оставили.
    notifyLead({
      kind:"availability",
      source:"account",
      staff:account.staff === true,
      orderNumber:order.orderNumber,
      name:order.contactName || account.name,
      contact:order.contactPhone || account.phone,
      methods:order.contactMethods,
      telegram:account.telegram,
      email:account.email,
      listingId:order.listingId,
      comment,
    });
    return { order };
  }
  const transition = actionUpdates[action];
  if (!transition) return { error:"invalid_order_action" };
  const result = await pool.query(
    `UPDATE customer_orders SET ${transition.set},updated_at=now()
      WHERE id=$1 AND customer_id=$2 AND ${transition.where}
      RETURNING id`,
    [orderId,account.id],
  );
  if (!result.rowCount) {
    const existing = await getOrder(account.id, orderId);
    return existing ? { error:"order_action_unavailable", order:existing } : { error:"order_not_found" };
  }
  return { order:await getOrder(account.id, orderId) };
}

export async function deleteCustomerOrder(request, orderId) {
  const account = await getSessionAccount(request);
  if (!account) return { error:"unauthorized" };
  const result = await pool.query(
    `DELETE FROM customer_orders
      WHERE id=$1 AND customer_id=$2
      RETURNING id`,
    [orderId,account.id],
  );
  if (!result.rowCount) {
    return { error:"order_not_found" };
  }
  return { ok:true, id:Number(result.rows[0].id) };
}
