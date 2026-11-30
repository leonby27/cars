import test from "node:test";
import assert from "node:assert/strict";
import { getPriceChange, formatChangeDate, formatChangePercent } from "../src/price-change.js";

const car = {
  source: "Che168",
  usdPrice: 27780,
  chinaPrice: 198600,
  year: 2025,
  type: "Электромобиль",
  city: "Shanghai",
};
const now = new Date("2026-08-25T12:00:00Z").getTime();
const changedAt = "2026-08-24T09:00:00Z";

test("a real re-pricing gives a direction and the previous landed price", () => {
  const cheaper = getPriceChange({ ...car, previousPriceUsd: 28900, priceChangedAt: changedAt }, now);
  assert.equal(cheaper.direction, "down");
  assert.ok(cheaper.previousTotalUsd > 0);
  const dearer = getPriceChange({ ...car, previousPriceUsd: 26500, priceChangedAt: changedAt }, now);
  assert.equal(dearer.direction, "up");
  assert.ok(dearer.previousTotalUsd < cheaper.previousTotalUsd);
});

test("hides the price-change indicator for Korean listings while Encar is paused", () => {
  const changes = { ...car, previousPriceUsd: 28900, priceChangedAt: changedAt };
  const korean = { ...changes, source: "Encar", sourceCurrency: "KRW", sourcePrice: 38000000 };
  assert.equal(getPriceChange(korean, now), null);
  assert.equal(getPriceChange({ ...korean, source: undefined, origin: "korea" }, now), null);
  assert.equal(getPriceChange({ ...changes, brand: "Hyundai" }, now)?.direction, "down");
});

test("exchange-rate noise and old changes are not shown", () => {
  assert.equal(getPriceChange({ ...car, previousPriceUsd: 27750, priceChangedAt: changedAt }, now), null);
  assert.equal(getPriceChange({ ...car, previousPriceUsd: 28900, priceChangedAt: "2026-06-01T09:00:00Z" }, now), null);
  assert.equal(getPriceChange({ ...car, previousPriceUsd: 28900 }, now), null);
  assert.equal(getPriceChange({ ...car, priceChangedAt: changedAt }, now), null);
  assert.equal(getPriceChange(car, now), null);
});

test("the tooltip date is written the Russian way", () => {
  assert.equal(formatChangeDate("2026-08-24T09:00:00Z"), "24 августа");
  assert.equal(formatChangeDate("nonsense"), null);
});

test("the tooltip shows how far the price moved, in percent", () => {
  const cheaper = getPriceChange({ ...car, previousPriceUsd: 28900, priceChangedAt: changedAt }, now);
  assert.ok(cheaper.currentTotalUsd > 0);
  assert.ok(cheaper.currentTotalUsd < cheaper.previousTotalUsd);
  const drop = formatChangePercent(cheaper.previousTotalUsd, cheaper.currentTotalUsd);
  assert.match(drop, /^−\d+(,\d)?%$/);
  assert.equal(formatChangePercent(1000, 1200), "+20%");
  assert.equal(formatChangePercent(1000, 996), "−0,4%");
  assert.equal(formatChangePercent(0, 1200), null);
  assert.equal(formatChangePercent(1000, null), null);
});

// Сервер рисует страницу по UTC, браузер — по часам посетителя; дата обязана совпасть,
// поэтому считается по Минску (UTC+3, без перехода на летнее время).
test("дата изменения цены считается по минскому времени", () => {
  assert.equal(formatChangeDate("2026-08-24T22:30:00Z"), "25 августа");
  assert.equal(formatChangeDate("2026-08-24T20:59:00Z"), "24 августа");
});
