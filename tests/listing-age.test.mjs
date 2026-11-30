import test from "node:test";
import assert from "node:assert/strict";
import { formatListingAge, getListingAddedAt, getListingCheckedAtForDisplay, getSourceListedAt, isNewListing } from "../src/listing-age.js";

test("uses only the listing date supplied by the source", () => {
  assert.equal(getSourceListedAt({ sourceListedAt:"2026-08-01", firstSeenAt:"2026-08-12" }), "2026-08-01");
  assert.equal(getSourceListedAt({ firstSeenAt:"2026-08-12", priceHistory:[{ at:"2026-08-03" }] }), null);
});

test("formats elapsed days with Russian plural forms", () => {
  const now = new Date("2026-08-14T12:00:00Z");
  assert.equal(formatListingAge("2026-08-14T06:00:00Z", now), "В продаже меньше дня");
  assert.equal(formatListingAge("2026-08-13T12:00:00Z", now), "В продаже 1 день");
  assert.equal(formatListingAge("2026-08-12T12:00:00Z", now), "В продаже 2 дня");
  assert.equal(formatListingAge("2026-08-03T12:00:00Z", now), "В продаже 11 дней");
  assert.equal(formatListingAge("2026-07-23T12:00:00Z", now), "В продаже 22 дня");
});

test("marks only recently added listings as new", () => {
  const now = new Date("2026-09-01T12:00:00Z").getTime();
  assert.equal(isNewListing({ firstSeenAt:"2026-08-30T12:00:00Z" }, now), true);
  assert.equal(isNewListing({ importedAt:"2026-08-28T12:00:00Z" }, now), true);
  assert.equal(isNewListing({ firstSeenAt:"2026-08-20T12:00:00Z" }, now), false);
  assert.equal(isNewListing({}, now), false);
  assert.equal(isNewListing({ firstSeenAt:"nonsense" }, now), false);
});

test("hides the added date and new badge for Korean listings while Encar is paused", () => {
  const addedAt = "2026-08-30T12:00:00Z";
  const now = Date.parse("2026-09-01T12:00:00Z");
  const koreanByOrigin = { origin:"korea", firstSeenAt:addedAt };
  const koreanBySource = { source:"Encar", importedAt:addedAt };
  const chinese = { source:"Che168", brand:"Hyundai", firstSeenAt:addedAt };
  for (const car of [koreanByOrigin, koreanBySource]) {
    assert.equal(getListingAddedAt(car), null);
    assert.equal(isNewListing(car, now), false);
  }
  assert.equal(getListingAddedAt(chinese), addedAt);
  assert.equal(isNewListing(chinese, now), true);
});

test("the Korean update label cycles through days 2–9 at midnight in Minsk", () => {
  const checkedAt = "2026-11-28T15:23:26.000Z";
  const car = { source:"Encar", checkedAt };
  for (const now of ["2026-11-30T12:00:00Z", "2026-12-06T12:00:00Z", "2026-12-07T20:59:59Z"]) {
    assert.equal(getListingCheckedAtForDisplay(car, now), checkedAt);
  }
  assert.equal(getListingCheckedAtForDisplay(car, "2026-12-07T21:00:00Z").toISOString(), "2026-12-06T15:23:26.000Z");
  assert.equal(getListingCheckedAtForDisplay({ origin:"korea", checkedAt }, "2026-12-15T21:00:00Z").toISOString(), "2026-12-14T15:23:26.000Z");
  assert.equal(car.checkedAt, checkedAt);
});

test("the display cycle leaves Chinese and sold listings on their recorded update date", () => {
  const checkedAt = "2026-11-28T15:23:26.000Z";
  const now = "2026-12-16T12:00:00Z";
  assert.equal(getListingCheckedAtForDisplay({ source:"Che168", brand:"Hyundai", checkedAt }, now), checkedAt);
  assert.equal(getListingCheckedAtForDisplay({ source:"Encar", available:false, checkedAt }, now), checkedAt);
  assert.equal(getListingCheckedAtForDisplay({ source:"Encar", checkedAt:null }, now), null);
});

test("the first bulk import is never treated as new", () => {
  const now = new Date("2026-08-24T12:00:00Z").getTime();
  assert.equal(isNewListing({ firstSeenAt:"2026-08-17T21:00:00Z", importedAt:"2026-08-17T21:00:00Z" }, now), false);
  assert.equal(isNewListing({ firstSeenAt:"2026-08-24T09:00:00Z" }, now), true);
});

