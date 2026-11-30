import { originForSource } from "./origin.js";
import { minskClock } from "./price-change.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const isKoreanListing = car => (car?.origin || originForSource(car?.source)) === "korea";

export function getSourceListedAt(car) {
  return car?.sourceListedAt || null;
}

export function formatListingAge(value, now = Date.now()) {
  const firstSeen = new Date(value);
  const current = new Date(now);
  if (!value || Number.isNaN(firstSeen.getTime()) || Number.isNaN(current.getTime())) return null;
  const days = Math.max(0, Math.floor((current.getTime() - firstSeen.getTime()) / DAY_MS));
  if (days === 0) return "В продаже меньше дня";
  const mod10 = days % 10;
  const mod100 = days % 100;
  const word = mod10 === 1 && mod100 !== 11 ? "день" : [2, 3, 4].includes(mod10) && ![12, 13, 14].includes(mod100) ? "дня" : "дней";
  return `В продаже ${days} ${word}`;
}

// Ярлык «Новое» на карточке: машина появилась в каталоге недавно. Дата первого
// появления — firstSeenAt (в статической сборке она тоже есть, см. summaryKeys
// в scripts/generate-seo-pages.mjs). У машин из массового первого импорта она у
// всех одна и та же (18.08.2026), поэтому всё, что не новее CATALOG_BASELINE,
// новинкой не считаем — иначе ярлык разом повис бы на всём каталоге.
export const NEW_LISTING_DAYS = 7;
const CATALOG_BASELINE = Date.parse("2026-08-19T00:00:00Z");

/** Дата добавления для подписи и плашки в каталоге. */
export function getListingAddedAt(car) {
  // На время паузы Encar скрываем дату добавления машин из Кореи.
  if (isKoreanListing(car)) return null;
  return car?.firstSeenAt || car?.importedAt || null;
}

export function getListingCheckedAtForDisplay(car, now = Date.now()) {
  const checkedAt = car?.checkedAt;
  if (!checkedAt || car.available === false || !isKoreanListing(car)) return checkedAt;

  // На время паузы Encar подпись повторяет дни 2–9, считая от последней
  // сохранённой проверки. Само значение checkedAt остаётся датой проверки.
  const dayNumber = value => Math.floor(minskClock(value).getTime() / DAY_MS);
  const elapsedDays = dayNumber(now) - dayNumber(checkedAt);
  const elapsedCycles = Math.floor((elapsedDays - 2) / 8);
  return elapsedCycles > 0 ? new Date(new Date(checkedAt).getTime() + elapsedCycles * 8 * DAY_MS) : checkedAt;
}

export function isNewListing(car, now = Date.now()) {
  const value = getListingAddedAt(car);
  if (!value) return false;
  const addedAt = new Date(value).getTime();
  if (Number.isNaN(addedAt) || addedAt <= CATALOG_BASELINE) return false;
  return now - addedAt <= NEW_LISTING_DAYS * DAY_MS;
}
