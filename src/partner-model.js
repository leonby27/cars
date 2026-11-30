import { completePhoneNumber, formatPhoneNational, phoneCountry, readPhoneInput } from "./phone-mask.js";

export const PARTNER_STATUSES = Object.freeze({
  new:"Новый",
  contact_unavailable:"Не отвечает",
  waiting:"Думает",
  declined:"Передумал",
  in_progress:"В работе",
  paid:"Оплатил",
  completed:"Завершён",
});
export function partnerRegistrationValues(value) {
  if (typeof value?.name !== "string" || typeof value?.phone !== "string") return null;
  const name = value.name.trim().replace(/\s+/g, " ");
  const phone = value.phone.trim();
  if (!name || name.length > 100 || !/^\+(375\d{9}|7\d{10})$/.test(phone)) return null;
  return { name, phone };
}
export function partnerPhoneLabel(value) {
  const phone = readPhoneInput(value);
  const original = String(value || "");
  const digits = original.replace(/\D/g, "").replace(/^00/, "");
  const canonical = phone && completePhoneNumber(phone);
  const supported = canonical && [canonical, phone.national, phone.country === "BY" ? `80${phone.national}` : `8${phone.national}`].includes(digits);
  return supported ? `${phoneCountry(phone.country).code} ${formatPhoneNational(phone)}` : original;
}
export function partnerSourceUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : "";
  } catch { return ""; }
}
export function isPartnerPath(value = "") {
  try { return /^\/partner(?:\/|$)/.test(new URL(String(value), "https://abcars.invalid").pathname); }
  catch { return false; }
}
export function partnerRequestUpdate(value) {
  if (!value || typeof value !== "object") return null;
  const update = {};
  if (Object.hasOwn(value, "status")) {
    if (!Object.hasOwn(PARTNER_STATUSES, value.status)) return null;
    update.status = value.status;
  }
  for (const field of ["note", "privateNote"]) {
    if (!Object.hasOwn(value, field)) continue;
    const note = value[field];
    if (typeof note !== "string" || note.length > 2000) return null;
    update[field] = note.trim();
  }
  return Object.keys(update).length ? update : null;
}

export function partnerStatusMatches(status, filter) {
  return filter === "all" || (filter === "active" ? status === "in_progress" || status === "waiting" : status === filter);
}

export function comparePartnerRequests(a, b) {
  const assignedA = Date.parse(a.assignedAt) || 0;
  const assignedB = Date.parse(b.assignedAt) || 0;
  const latestA = a.status === "new" ? assignedA : Date.parse(a.updatedAt) || assignedA;
  const latestB = b.status === "new" ? assignedB : Date.parse(b.updatedAt) || assignedB;
  return Number(b.status === "new") - Number(a.status === "new") ||
    latestB - latestA || assignedB - assignedA || b.id.localeCompare(a.id);
}

export function partnerCustomerMatch(customer, needle) {
  if (!needle || !customer) return "";
  const phone = customer.phone || "";
  const digits = phone.replace(/\D/g, "");
  const searchDigits = needle.replace(/\D/g, "");
  const phoneMatch = searchDigits && /^[+\d\s().-]+$/.test(needle) &&
    (phone.includes(needle) || (searchDigits.length >= 3 && digits.includes(searchDigits)));
  if (phoneMatch) return digits.length >= 7 ? `Телефон •••• ${digits.slice(-2)}` : "Совпадение по телефону";
  return (customer.name || "").toLowerCase().includes(needle) ? `Клиент: ${customer.name.trim().split(/\s+/)[0]}` : "";
}

export function partnerCounts(requests = []) {
  return { new:requests.filter((r) => r.status === "new").length, active:requests.filter((r) => partnerStatusMatches(r.status, "active")).length, completed:requests.filter((r) => r.status === "completed").length };
}
