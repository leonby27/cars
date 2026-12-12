import "../config/load-env.mjs";
import http from "node:http";
import { SITE } from "../src/site-profile.js";
import { pool } from "./db.mjs";
import { handleApiRequest, refreshRates } from "./handler.mjs";
import { expirePendingAnalyticsVisits, flushSiteRequests, loadSiteRequests } from "./analytics.mjs";

const host = process.env.API_HOST || "0.0.0.0";
const port = Number(process.env.API_PORT || 8787);
const server = http.createServer(handleApiRequest);

// `node --watch` перезапускает сервер, отправляя SIGTERM и дожидаясь выхода процесса.
// Живые keep-alive соединения от vite не дают серверу закрыться сами, поэтому рвём их
// и выходим по таймеру: без этого процесс висел бы навсегда, watch не поднял бы новый,
// и локальный API молча исчезал после правок server/*.mjs.
let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  const force = setTimeout(() => process.exit(0), 3000);
  force.unref();
  server.close();
  server.closeAllConnections?.();
  clearInterval(siteRequestsTimer);
  clearInterval(ratesTimer);
  try {
    // Память о заходах — в базу, чтобы новый процесс поднял её и не открывал окно
    // для накрутки счётчика.
    await flushSiteRequests();
    await pool.end();
  } catch {}
  clearTimeout(force);
  process.exit(0);
};

// Прошлый процесс может ещё держать порт доли секунды после перезапуска: ждём и
// пробуем снова, вместо падения, после которого порт остался бы без сервера.
let retries = 0;
server.on("error", (error) => {
  if (error.code !== "EADDRINUSE" || closing) {
    console.error(error);
    process.exit(1);
  }
  if (retries >= 40) {
    console.error(`Порт ${port} занят: сервер не поднялся за 10 секунд.`);
    process.exit(1);
  }
  retries += 1;
  setTimeout(() => server.listen(port, host), 250);
});

// Память «с этого адреса недавно открывали сайт» переживает перезапуск через базу:
// поднимаем её до первых запросов и сбрасываем каждые 15 секунд.
const SITE_REQUESTS_FLUSH_MS = 15 * 1000;
await loadSiteRequests();
const syncRates = () => refreshRates().catch(error => console.error("Не удалось обновить курсы НБРБ", error.code));
await syncRates();
const ratesTimer = setInterval(syncRates, 15000);
ratesTimer.unref();
const siteRequestsTimer = setInterval(() => {
  flushSiteRequests();
  expirePendingAnalyticsVisits();
}, SITE_REQUESTS_FLUSH_MS);
siteRequestsTimer.unref();

server.listen(port, host, () => console.log(`${SITE.company.brand} API: http://127.0.0.1:${port}`));

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
