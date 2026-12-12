// A small aggregate over indexed change dates, without loading vehicle payloads.
// Counts also catch deletion; visibility is independent of listing content.
export async function catalogDataRevision(db, onRates) {
  const {rows} = await db.query(`SELECT
    (SELECT rates FROM catalog_exchange_rates WHERE singleton) AS rates,
    (SELECT max(content_changed_at)::text FROM listings) AS content,
    (SELECT max(last_seen_at)::text FROM listings) AS seen,
    (SELECT max(sold_at)::text FROM listings WHERE status='unavailable') AS sold,
    (SELECT max(updated_at)::text FROM vehicles) AS vehicles,
    (SELECT max(updated_at)::text FROM catalog_sources) AS sources,
    (SELECT count(*)::text FROM listings) AS listing_count,
    (SELECT count(*)::text FROM vehicles) AS vehicle_count,
    (SELECT count(*)::text || ':' || COALESCE(bit_xor(hashtextextended(listing_id,0)),0)::text
      FROM catalog_hidden_duplicates) AS visibility`);
  if (!rows[0]) throw new Error('Catalog revision unavailable');
  onRates?.(rows[0].rates);
  return JSON.stringify(rows[0]);
}
