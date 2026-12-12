import { pausedSources } from "../src/availability-policy.js";

// Keep the same CRM record, device and attribution as a normal enquiry.
// The database decides the origin, including for submissions from old tabs.
export async function savePausedAvailability(db, { listingId, name, contact, calculation, account = false }) {
  if (!pausedSources.length) return null;
  const { rows } = await db.query(
    `INSERT INTO order_drafts (listing_id, customer_name, contact, calculation, status)
       SELECT l.id, $2, $3, $4, $5 FROM catalog_listings l
       WHERE l.id=$1 AND l.status='active' AND l.source=ANY($6::text[])
       RETURNING id, listing_id, status, created_at`,
    [listingId, name, contact, JSON.stringify(calculation), account ? "paused_account" : "paused_site", pausedSources],
  );
  return rows[0] ? { ...rows[0], availabilityPaused:true } : null;
}
