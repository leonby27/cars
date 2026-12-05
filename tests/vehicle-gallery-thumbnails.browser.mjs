// Run with node tests/vehicle-gallery-thumbnails.browser.mjs.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "vite";
import { createSeoRenderer } from "../server/seo-render.mjs";

const path = "/cars/60551711";
const images = ["transient", "fallback", "missing"].map(
  name => `https://erscglobal2.autoimg.cn/escimg/auto/g34/1400x0_c42_${name}.jpg.webp`,
);
const car = {
  id: "che168-60551711", title: "Geely Monjaro 2026", brand: "Geely", model: "Monjaro",
  year: 2026, origin: "china", available: true, image: images[0], images,
};
const bootData = { carId: car.id, carValue: car, relatedValue: [] };
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="450"><rect width="100%" height="100%" fill="green"/></svg>';
const vite = await createServer({
  logLevel: "error",
  optimizeDeps: { entries: ["src/main.jsx"] },
  server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
});
let browser;
let releaseClient;
try {
  await vite.listen();
  const base = vite.resolvedUrls.local[0].replace(/\/$/, "");
  const shell = await vite.transformIndexHtml(path, '<html lang="ru"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>');
  const { renderCarApp } = await vite.ssrLoadModule("/src/entry-server.jsx");
  const appRoot = renderCarApp(path, { car });
  const { html } = createSeoRenderer({ shell, siteUrl: base }).carPage({ car, appRoot, appRootPath: path, bootData });

  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route(base + path, route => route.fulfill({ contentType: "text/html", body: html }));
  await page.route("**/api/**", route => route.fulfill({ json: {} }));
  await page.route(/\/api\/cars\/(?:che168-)?60551711$/, route => route.fulfill({ json: car }));
  const clientReady = new Promise(resolve => { releaseClient = resolve; });
  await page.route("**/src/main.jsx", async route => {
    await clientReady;
    await route.continue();
  });
  await page.route("**/photo/**", route => {
    const url = new URL(route.request().url());
    const preview = url.pathname.includes("600x0");
    const failed = url.pathname.endsWith("missing.jpg.webp") || (preview && (
      url.pathname.endsWith("fallback.jpg.webp") || !url.searchParams.has("gallery-retry")
    ));
    return failed
      ? route.fulfill({ status: 503, headers: { "cache-control": "no-store" } })
      : route.fulfill({ contentType: "image/svg+xml", body: svg });
  });

  await page.goto(base + path, { waitUntil: "commit" });
  await page.locator(".gallery-thumbs button").first().scrollIntoViewIfNeeded();
  await page.waitForFunction(() => {
    const thumb = document.querySelector(".gallery-thumbs img");
    return thumb?.currentSrc && thumb.complete && thumb.naturalWidth === 0;
  });
  await page.evaluate(() => { window.serverThumb = document.querySelector(".gallery-thumbs img"); });
  releaseClient();

  for (const rail of [".gallery-thumbs", ".gallery-modal-rail"]) {
    if (rail === ".gallery-modal-rail") await page.getByRole("button", { name: "Все фото", exact: true }).click();
    await page.waitForFunction(selector => {
      const buttons = document.querySelectorAll(`${selector} button`);
      const preview = buttons[0]?.querySelector("img");
      const fallback = buttons[1]?.querySelector("img");
      return preview?.naturalWidth > 0 && preview.src.includes("gallery-retry=1") &&
        fallback?.naturalWidth > 0 && fallback.src.includes("1400x0");
    }, rail);
    await page.locator(`${rail} button`).last().locator(".gallery-thumb-unavailable").waitFor();
  }
  assert.equal(await page.evaluate(() => window.serverThumb === document.querySelector(".gallery-thumbs img")), true);
  assert.deepEqual(errors, []);
  console.log("PASS: gallery thumbnails recover after a 503 before hydration, try the source size, and handle missing images in both galleries");
} finally {
  releaseClient?.();
  await browser?.close();
  await vite.close();
}
