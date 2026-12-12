// Initial snapshot for offline previews and installations without a database.
export const fallbackRates = Object.freeze({
  usdByn:3.0228, cnyBynPer10:4.5319, eurByn:3.2848, krwBynPer1000:2.2698, rubBynPer100:3.6688, rateDate:"12.12.2026",
});

export const currencies = {
  USD: ["usdByn", 1, 2, 6],
  CNY: ["cnyBynPer10", 10, 0.2, 1],
  EUR: ["eurByn", 1, 2, 7],
  KRW: ["krwBynPer1000", 1000, 0.001, 0.01],
  RUB: ["rubBynPer100", 100, 0.01, 0.1],
};

export function isoRateDate(date) {
  const iso = String(date).split(".").reverse().join("-");
  if (!/^20\d\d-\d\d-\d\d$/.test(iso) || !Number.isFinite(Date.parse(iso)) ||
      new Date(iso).toISOString().slice(0, 10) !== iso) throw Error("Некорректная дата курса НБРБ");
  return iso;
}

export function checkedRates(input) {
  const rateDate = input?.rateDate;
  isoRateDate(rateDate);
  const result = { rateDate };
  for (const [code, [key, scale, min, max]] of Object.entries(currencies)) {
    const value = input[key];
    if (!Number.isFinite(value) || value / scale < min || value / scale > max)
      throw Error(`Некорректный курс НБРБ для ${code}`);
    result[key] = value;
  }
  return result;
}

// RUB is display-only. Customs age changes at the month boundary.
export function estimateKey(rates) {
  const { usdByn, eurByn, cnyBynPer10, krwBynPer1000, rateDate } = rates;
  return [usdByn, eurByn, cnyBynPer10, krwBynPer1000, rateDate.slice(3)].join("/");
}

// The Vite SSR bundle and the API import separate copies of this module in
// one process. Share only the public exchange rates across those copies.
const key = Symbol.for("abcars.exchange-rates.v1");
export const currentRates = globalThis[key] ??= { ...fallbackRates };
export const applyRates = rates => Object.assign(currentRates, checkedRates(rates));
if (typeof process !== "undefined" && process.versions?.node && process.env.ABCARS_BUILD_RATES) {
  applyRates(JSON.parse(process.env.ABCARS_BUILD_RATES));
}
export function applyResponseRates(response) {
  const header = response.headers?.get?.("x-abcars-rates");
  if (!header) return false;
  const rates = checkedRates(JSON.parse(header));
  if (isoRateDate(rates.rateDate) < isoRateDate(currentRates.rateDate)) return false;
  const before = rateVersion();
  applyRates(rates);
  return before !== rateVersion();
}

export const rateVersion = () => Object.keys(fallbackRates).map(name => currentRates[name]).join("/");
