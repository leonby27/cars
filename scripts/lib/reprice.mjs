import { setTimeout as sleep } from "node:timers/promises";
import { estimateLandedCost } from "../../src/pricing.js";
import { applyRates, checkedRates, currentRates, estimateKey, isoRateDate } from "../../src/exchange-rates.js";

const activeListings = `SELECT l.id, l.estimated_total_usd, l.price_cny,
    l.source, p."sourceCurrency" AS source_currency, p."sourcePrice" AS source_price,
    p."usdPrice" AS usd_price, p."priceBasis" AS price_basis,
    p."fobPriceUsd" AS fob_price_usd, p."fobPort" AS fob_port,
    v.model_year AS year, v.powertrain AS type,
    p."sourceFuelType" AS fuel_type,
    COALESCE(s.transmission, p.transmission) AS transmission,
    COALESCE(s.engine, p.engine) AS engine, l.city,
    p."manufactureDate" AS manufacture_date, p.dimensions, p."curbWeight" AS curb_weight
  FROM listings l JOIN vehicles v ON v.id = l.vehicle_id
  CROSS JOIN LATERAL jsonb_to_record(l.source_payload) AS p(
    "sourceCurrency" text, "sourcePrice" text, "usdPrice" text, "priceBasis" text, "fobPriceUsd" text, "fobPort" text,
    "sourceFuelType" text, transmission text, engine text, "manufactureDate" text,
    dimensions text, "curbWeight" text)
  CROSS JOIN LATERAL jsonb_to_record(v.specifications) AS s(transmission text, engine text)
  WHERE l.status='active'`;

export function baseEstimate(row) {
  return estimateLandedCost({
    source: row.source,
    sourceCurrency: row.source_currency,
    sourcePrice: row.source_price,
    usdPrice: Number(row.usd_price) || 0,
    priceBasis: row.price_basis,
    fobPriceUsd: Number(row.fob_price_usd) || 0,
    fobPort: row.fob_port,
    chinaPrice: Number(row.price_cny) || 0,
    year: row.year,
    type: row.type,
    engine: row.engine,
    sourceFuelType: row.fuel_type,
    transmission: row.transmission,
    city: row.city,
    // Дата выпуска — не мелочь: возраст считается по ней, а на трёх и пяти годах
    // стоят пороги ставок и порог НДС. Без неё расчёт откатывался на модельный год,
    // и сохранённая цена расходилась с той, что видит человек в карточке, на ~20%
    // у машин около пятилетнего рубежа. По этому же числу работают сортировка
    // «дешёвые» и фильтр «цена до», поэтому расхождение видно и в выдаче каталога.
    manufactureDate: row.manufacture_date,
    dimensions: row.dimensions,
    curbWeight: row.curb_weight,
  }, { quotaOver:true, refund50:false }).totalUsd;
}

// One transaction for the whole publication. Readers see the previous version
// throughout. FETCH bounds JS memory and pauses between writes limit I/O bursts.
export async function publishRates(db, { incoming, force = false, dry = false, pauseMs = 50 } = {}) {
  const prior = { ...currentRates };
  await db.query("BEGIN");
  try {
    await db.query("SET LOCAL lock_timeout = '15s'");
    const { rows } = await db.query("SELECT rates FROM catalog_exchange_rates WHERE singleton FOR UPDATE");
    const previous = checkedRates(rows[0]?.rates);
    const next = incoming ? checkedRates(incoming) : previous;
    if (isoRateDate(next.rateDate) < isoRateDate(previous.rateDate)) throw Error("Получен устаревший курс НБРБ");
    const changed = JSON.stringify(previous) !== JSON.stringify(next);
    const result = { date: next.rateDate, changed, scanned: 0, updated: 0, dry };
    if (force || estimateKey(previous) !== estimateKey(next)) {
      applyRates(next);
      await db.query(`DECLARE active_prices NO SCROLL CURSOR FOR ${activeListings}`);
      for (;;) {
        const batch = await db.query("FETCH FORWARD 1000 FROM active_prices");
        if (!batch.rows.length) break;
        result.scanned += batch.rows.length;
        const updates = [];
        for (const row of batch.rows) {
          const est = baseEstimate(row);
          if (!Number.isFinite(est) || est <= 0) throw Error(`Не удалось рассчитать цену ${row.id}`);
          if (Math.abs(est - Number(row.estimated_total_usd || 0)) >= 1) updates.push({ id: row.id, est });
        }
        if (dry) result.updated += updates.length;
        else if (updates.length) {
          const written = await db.query(`UPDATE listings l SET estimated_total_usd = v.est
            FROM jsonb_to_recordset($1::jsonb) AS v(id text, est numeric)
            WHERE l.id=v.id AND l.status='active' AND l.estimated_total_usd IS DISTINCT FROM v.est`,
            [JSON.stringify(updates)]);
          result.updated += written.rowCount;
        }
        if (!dry && pauseMs) await sleep(pauseMs);
      }
      await db.query("CLOSE active_prices");
    }
    if (!dry && changed) {
      await db.query("UPDATE catalog_exchange_rates SET rates=$1, published_at=clock_timestamp() WHERE singleton", [next]);
    }
    await db.query(dry ? "ROLLBACK" : "COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    applyRates(prior);
  }
}
