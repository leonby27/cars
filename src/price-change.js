import { estimateLandedCost, sourceCurrencyOf, sourceUsdRate } from "./pricing.js";
import { originForSource } from "./origin.js";

const DAY_MS = 24 * 60 * 60 * 1000;
// Сколько дней стрелка держится на карточке. Дальше изменение уже не новость.
export const PRICE_CHANGE_DAYS = 30;
// Мелкие колебания курса дня источника — не переоценка (см. refresh-che168.mjs).
const MIN_STEP_USD = 100;

const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];

// Даты считаем по Минску, а не по часам того, кто рисует: страницу рисует и сервер
// (он живёт по UTC), и браузер посетителя, и число с месяцем у них обязаны совпасть —
// иначе с полуночи до трёх ночи по Минску готовая разметка расходилась с первым кадром.
// В Беларуси нет перехода на летнее время, сдвиг постоянный.
const MINSK_OFFSET_MS = 3 * 3600 * 1000;
/** Та же дата, сдвинутая так, что её getUTC* дают минские число, месяц и год. */
export const minskClock = (value) => new Date(new Date(value).getTime() + MINSK_OFFSET_MS);

export function formatChangeDate(value) {
  const date = minskClock(value);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
}

// Цена «под ключ» до переоценки: тот же расчёт, что и для текущей цены, только с
// прошлой ценой машины в Китае. Поэтому переключатели валюты и квоты работают и
// для старой цены — она пересчитывается, а не берётся замороженным числом.
export function getPriceChange(car, now = Date.now()) {
  // На время паузы Encar скрываем отметку о переоценке машин из Кореи.
  if ((car?.origin || originForSource(car?.source)) === "korea") return null;
  const previousUsd = Number(car?.previousPriceUsd) || 0;
  const currentUsd = Number(car?.usdPrice) || 0;
  const changedAt = car?.priceChangedAt ? new Date(car.priceChangedAt).getTime() : NaN;
  if (!previousUsd || !currentUsd || Number.isNaN(changedAt)) return null;
  if (now - changedAt > PRICE_CHANGE_DAYS * DAY_MS) return null;
  if (Math.abs(currentUsd - previousUsd) < MIN_STEP_USD) return null;
  // Прошлая цена в валюте продавца — по курсу этой валюты (юани или воны).
  const previousSource = Math.round(previousUsd / sourceUsdRate(sourceCurrencyOf(car)) / 100) * 100;
  const previous = estimateLandedCost({ ...car, usdPrice: previousUsd, sourcePrice: previousSource, chinaPrice: previousSource });
  if (!Number.isFinite(previous?.totalUsd)) return null;
  const current = estimateLandedCost(car);
  return {
    direction: currentUsd > previousUsd ? "up" : "down",
    previousTotalUsd: previous.totalUsd,
    // Разницу считаем по цене «под ключ», а не по цене в Китае: в подсказке стоит
    // та же сумма, что и на карточке, поэтому и вычитать надо её.
    currentTotalUsd: Number.isFinite(current?.totalUsd) ? current.totalUsd : null,
    changedAt,
  };
}

// Насколько цена изменилась в процентах от прежней. Мелкую переоценку показываем
// с десятой долей: округление до целых превращало «+0,4%» в «0%».
export function formatChangePercent(previousTotalUsd, currentTotalUsd) {
  if (!previousTotalUsd || !Number.isFinite(currentTotalUsd)) return null;
  const share = ((currentTotalUsd - previousTotalUsd) / previousTotalUsd) * 100;
  const size = Math.abs(share);
  const rounded = size < 10 ? Math.round(size * 10) / 10 : Math.round(size);
  return `${share < 0 ? "−" : "+"}${String(rounded).replace(".", ",")}%`;
}
