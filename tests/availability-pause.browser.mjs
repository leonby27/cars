// node tests/availability-pause.browser.mjs — all submissions stay in Playwright.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "vite";
import { fallbackRates } from "../src/exchange-rates.js";

const vite = await createServer({
  logLevel:"error", optimizeDeps:{ entries:["src/main.jsx"] },
  server:{ host:"127.0.0.1", port:0, hmr:false, watch:null },
});
let browser;
try {
  await vite.listen();
  const base = vite.resolvedUrls.local[0];
  browser = await chromium.launch();
  for (const [source, signedIn, phone, title] of [
    ["Che168", false, "290000000", /Китая временно недоступны/],
    ["Guazi", true, null, /Китая временно недоступны/],
    ["Che168", false, "+79000000000", /из РФ временно недоступны/],
    ["Encar", false, "290000000", /Заявка принята/],
  ]) {
    const paused = source !== "Encar";
    const car = { id:source.toLowerCase()+"-60551711", source, title:"Geely Monjaro 2026",
      brand:"Geely", model:"Monjaro", year:2026, origin:paused ? "china" : "korea",
      available:true, chinaPrice:100000, images:[] };
    const page = await browser.newPage({ viewport:{ width:signedIn ? 1280 : 390, height:840 } });
    page.setDefaultTimeout(10000);
    let attempts = 0;
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (!url.href.startsWith(base) || url.pathname.startsWith("/photo/")) return route.abort();
      if (!url.pathname.startsWith("/api/")) return route.continue();
      const json = data => route.fulfill({ json:data });
      if (url.pathname === "/api/auth/me") return json({ user:signedIn ? { id:1, name:"Test", phone:"375290000000" } : null });
      if (url.pathname === "/api/rates") return json(fallbackRates);
      if (url.pathname.startsWith("/api/cars/")) return json(car);
      if (route.request().method() === "POST" && url.pathname === (signedIn ? "/api/account/orders" : "/api/order-drafts")) {
        assert.equal(route.request().postDataJSON().listingId, car.id);
        attempts++;
        return json({ availabilityPaused:paused });
      }
      return json({ items:[], orders:[], total:0 });
    });
    await page.goto(base+"cars/"+(paused ? "" : "kr-")+"60551711");
    await page.locator(".availability-primary-cta:visible").first().click();
    if (!signedIn) {
      const form = page.locator(".availability-lead-modal");
      await form.locator('input[autocomplete="name"]').fill("Тест");
      await form.locator('input[type="tel"]').fill(phone);
      await form.locator('button[type="submit"]').click();
    }
    const modal = page.locator(".availability-request-modal");
    await modal.waitFor();
    assert.match((await modal.locator("h2").innerText()).replace(/\s+/g, " "), title);
    assert.doesNotMatch(await modal.innerText(), /Das Drive/);
    assert.equal(attempts, 1);
    assert.equal(await modal.locator(".availability-request-icon").count(), paused ? 0 : 1);
    await page.keyboard.press("Escape");
    await modal.waitFor({ state:"detached" });
    await page.close();
    console.log("OK", source, signedIn ? "account" : "guest", title);
  }
} finally {
  await browser?.close();
  await vite.close();
}
