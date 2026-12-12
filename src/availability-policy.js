import { fromPhrase, ORIGIN_SOURCES } from "./origin.js";
import { SITE } from "./site-profile.js";

// Restore intake by removing the country from this list. Already paused
// submissions must remain in analytics and must never be dispatched later.
export const pausedOrigins = SITE.id === "abcars" ? ["china"] : [];
export const pausedSources = pausedOrigins.flatMap(origin => ORIGIN_SOURCES[origin]);
export const chinaPauseTitle = `Заявки на авто ${fromPhrase("china")} временно недоступны`;
export const chinaPauseText = `Мы временно не принимаем заявки на автомобили ${fromPhrase("china")}. Попробуйте позже.`;

export function availabilityResult({ phone = "", paused = false } = {}) {
  // Kazakhstan also uses +7.
  if (/^7[3489]/.test(phone.replace(/\D/g, ""))) return "russian-phone";
  return paused ? "china-paused" : "sent";
}
