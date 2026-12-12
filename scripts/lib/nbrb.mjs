import { checkedRates, currencies } from "../../src/exchange-rates.js";

export async function fetchRates(request = fetch, now = Date.now()) {
  const today = new Date(now + 3 * 3600_000).toISOString().slice(0, 10);
  const signal = AbortSignal.timeout(15000);
  const pairs = await Promise.all(Object.entries(currencies).map(async ([code, [key, scale]]) => {
    const response = await request(`https://api.nbrb.by/exrates/rates/${code}?parammode=2`,
      { signal, headers: { accept: "application/json" } });
    if (!response.ok) throw Error(`НБРБ ${code}: HTTP ${response.status}`);
    const data = await response.json();
    const date = String(data.Date).slice(0, 10);
    if (data.Cur_Abbreviation !== code || !Number.isInteger(data.Cur_Scale) || data.Cur_Scale <= 0 ||
        !Number.isFinite(data.Cur_OfficialRate) || date !== today)
      throw Error(`НБРБ: неверные данные или дата для ${code}`);
    return [key, Number((data.Cur_OfficialRate * scale / data.Cur_Scale).toFixed(4))];
  }));
  return checkedRates({ ...Object.fromEntries(pairs), rateDate: today.split("-").reverse().join(".") });
}
