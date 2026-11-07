import test from "node:test";
import assert from "node:assert/strict";
import { isPhoneLayout, spreadStart, pagesFor, adjacentPosition, progressPercent, lastVisiblePage } from "../src/reader-model.js";

test("phones use the mobile reader in portrait and landscape", () => {
  const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)";
  const androidPhone = "Mozilla/5.0 (Linux; Android 14; Mobile)";
  assert.equal(isPhoneLayout(390, 844, iphone, true), true);
  assert.equal(isPhoneLayout(844, 390, iphone, true), true);
  assert.equal(isPhoneLayout(915, 412, androidPhone, true), true);
  assert.equal(isPhoneLayout(390, 844, "desktop browser", false), true);
  assert.equal(isPhoneLayout(1024, 768, "tablet", true), false);
  assert.equal(isPhoneLayout(1200, 600, "desktop browser", false), false);
});

test("PDF-only spreads preserve the front cover and stop at the last page", () => {
  assert.deepEqual(pagesFor(1, 5, false, false), [null, 1]);
  assert.deepEqual(pagesFor(3, 5, false, false), [2, 3]);
  assert.deepEqual(pagesFor(5, 5, false, false), [4, 5]);
  assert.equal(adjacentPosition(1, 5, false, false, 1), 2);
  assert.equal(adjacentPosition(4, 5, false, false, 1), 4);
  assert.equal(adjacentPosition(2, 5, false, false, -1), 1);
});

test("custom covers precede the PDF without changing its page numbers", () => {
  assert.deepEqual(pagesFor(0, 4, false, true), [null, 0]);
  assert.deepEqual(pagesFor(1, 4, false, true), [1, 2]);
  assert.deepEqual(pagesFor(4, 4, false, true), [3, 4]);
  assert.equal(adjacentPosition(0, 4, false, true, 1), 1);
  assert.equal(adjacentPosition(1, 4, false, true, -1), 0);
  assert.equal(adjacentPosition(3, 4, false, true, 1), 3);
  assert.equal(adjacentPosition(0, 4, true, true, 1), 1);
  assert.equal(adjacentPosition(1, 4, true, true, -1), 0);
  assert.equal(spreadStart(4, true), 3);
});

test("progress is bounded, and unread books start empty", () => {
  assert.equal(progressPercent(1, 100, false), 0);
  assert.equal(progressPercent(0, 100, true), 0);
  assert.equal(progressPercent(25, 100, true), 25);
  assert.equal(progressPercent(200, 100, true), 100);
  assert.equal(progressPercent(2, 0, true), 0);
  assert.equal(progressPercent(lastVisiblePage(3, 4, false, true), 4, true), 100);
  assert.equal(progressPercent(lastVisiblePage(4, 5, false, false), 5, true), 100);
});

test("turning through short documents visits every PDF page exactly once", () => {
  for (let total = 1; total <= 8; total++) {
    for (const hasCover of [false, true]) for (const single of [false, true]) {
      let position = hasCover ? 0 : 1;
      const seen = [];
      while (true) {
        seen.push(...pagesFor(position, total, single, hasCover).filter((page) => page !== null));
        const next = adjacentPosition(position, total, single, hasCover, 1);
        if (next === position) break;
        assert.equal(adjacentPosition(next, total, single, hasCover, -1), position);
        position = next;
      }
      assert.deepEqual(seen, [...(hasCover ? [0] : []), ...Array.from({ length: total }, (_, index) => index + 1)]);
    }
  }
});
