// TEST_BASE_URL=http://localhost:5173 node tests/partner-landing.browser.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright";

const base = process.env.TEST_BASE_URL || "http://localhost:5174";
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ reducedMotion:"reduce" });
  await page.route("**/api/partner/dashboard", route => route.fulfill({ status:401, json:{} }));
  await page.goto(new URL("/partner", base).href, { waitUntil:"domcontentloaded" });
  const hero = page.locator(".partner-hero");
  await hero.locator("img").evaluate(async image => {
    await image.decode();
    await document.fonts.ready;
  });

  const demo = page.locator(".partner-demo");
  await demo.locator("img").evaluate(image => image.decode());
  const stages = demo.getByRole("button");
  const preview = demo.locator(".partner-deal-preview");
  assert.equal(await demo.locator("form").count(), 0);
  assert.equal(await stages.count(), 3);
  for (const width of [1440, 1121, 1120, 1024, 981, 841, 768, 741, 740, 701, 390, 320]) {
    await page.setViewportSize({ width, height:900 });
    const height = await demo.evaluate(section => section.offsetHeight);
    for (const [index, status] of ["new", "in_progress", "completed"].entries()) {
      await stages.nth(index).click();
      assert.equal(await stages.nth(index).getAttribute("aria-pressed"), "true");
      assert.equal(await preview.getAttribute("data-stage"), status);
      assert.equal(await preview.locator(".partner-deal-message [aria-hidden=false]").count(), 1);
      assert.equal(await demo.evaluate(section => section.offsetHeight), height, `Stage switch shifts content at ${width}px`);
    }
    const layout = await hero.evaluate(element => {
      const login = element.querySelector(".partner-login-card");
      const offer = element.querySelector(".partner-offer");
      const art = element.querySelector("img");
      return {
        // A picture with display:contents can put extra source nodes into the grid.
        rows:getComputedStyle(element).gridTemplateRows.split(" ").length,
        loginFirst:login.offsetLeft + login.offsetWidth <= offer.offsetLeft ||
          login.offsetTop + login.offsetHeight <= offer.offsetTop,
        artOnRight:art.offsetLeft >= offer.offsetLeft + offer.offsetWidth - 1,
        artBelow:art.offsetTop >= offer.offsetTop + offer.offsetHeight - 1,
        overflow:document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });
    assert.equal(layout.rows, width > 1120 ? 1 : width > 740 ? 2 : 3, `Unexpected hero rows at ${width}px`);
    assert.ok(layout.loginFirst, `Login overlaps the offer at ${width}px`);
    assert.ok(width > 1120 ? layout.artOnRight : layout.artBelow, `Misplaced illustration at ${width}px`);
    assert.ok(!layout.overflow, `Page overflows at ${width}px`);
  }
} finally {
  await browser.close();
}
