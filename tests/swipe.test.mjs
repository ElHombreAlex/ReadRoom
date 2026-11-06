import test from "node:test";
import assert from "node:assert/strict";
import { installPageSwipe } from "../src/swipe.js";

class TestFrame extends EventTarget {
  clientWidth = 400;
  classList = { add() {}, remove() {} };
  setPointerCapture() {}
}
function pointer(type, x, y = 100) {
  const event = new Event(type, { cancelable: true });
  Object.assign(event, { pointerId: 1, pointerType: "touch", isPrimary: true, button: 0, clientX: x, clientY: y });
  return event;
}

test("long swipes turn the page while short or blocked swipes do not", () => {
  const previous = { matchMedia: globalThis.matchMedia, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame };
  globalThis.matchMedia = () => ({ matches: true });
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  try {
    const frame = new TestFrame();
    const turns = [];
    const previews = [];
    let clearCount = 0;
    const leaf = { style: {}, isConnected: true };
    installPageSwipe(frame, {
      canTurn: (direction) => direction > 0,
      getLeaf: () => leaf,
      turn: (direction) => turns.push(direction),
      showPreview: (direction) => previews.push(direction),
      clearPreview: () => { clearCount++; },
    });
    frame.dispatchEvent(pointer("pointerdown", 300));
    frame.dispatchEvent(pointer("pointermove", 180));
    frame.dispatchEvent(pointer("pointerup", 180));
    assert.deepEqual(turns, [1]);
    assert.deepEqual(previews, [1]);
    frame.dispatchEvent(pointer("pointerdown", 300));
    frame.dispatchEvent(pointer("pointermove", 280));
    frame.dispatchEvent(pointer("pointerup", 280));
    frame.dispatchEvent(pointer("pointerdown", 100));
    frame.dispatchEvent(pointer("pointermove", 250));
    frame.dispatchEvent(pointer("pointerup", 250));
    assert.deepEqual(turns, [1]);
    assert.ok(clearCount >= 2);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  }
});
