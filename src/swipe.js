// Pointer events unify touch, pen and mouse. The outgoing page follows the
// finger; the reader commits the turn only after the next spread is ready.
export function installPageSwipe(frame, { canTurn, getLeaf, turn, showPreview = () => {}, clearPreview = () => {} }) {
  let gesture = null;
  let animationFrame = 0;

  function resetLeaf(leaf, animate = true) {
    if (!leaf) return;
    const start = leaf.style.transform || "rotateY(0deg)";
    leaf.style.transform = "";
    leaf.style.opacity = "";
    leaf.style.transformOrigin = "";
    if (animate && leaf.isConnected && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      leaf.animate([{ transform: start }, { transform: "rotateY(0deg)" }], { duration: 180, easing: "ease-out" });
    }
  }

  function paint() {
    animationFrame = 0;
    if (!gesture?.leaf || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const amount = Math.min(1, Math.abs(gesture.dx) / Math.max(180, frame.clientWidth * 0.55));
    const angle = Math.min(74, amount * 82) * (gesture.direction > 0 ? -1 : 1);
    gesture.leaf.style.transformOrigin = gesture.direction > 0 ? "left center" : "right center";
    gesture.leaf.style.transform = `rotateY(${angle}deg)`;
    gesture.leaf.style.opacity = String(1 - amount * 0.2);
  }

  frame.addEventListener("pointerdown", (event) => {
    if (event.isPrimary === false || (event.pointerType === "mouse" && event.button !== 0)) return;
    gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, dx: 0, direction: 0, leaf: null, dragging: false };
    try { frame.setPointerCapture(event.pointerId); } catch { /* Some touch browsers do not expose capture. */ }
  });
  frame.addEventListener("pointermove", (event) => {
    if (!gesture || gesture.id !== event.pointerId) return;
    const dx = event.clientX - gesture.x;
    const dy = event.clientY - gesture.y;
    if (!gesture.dragging && (Math.abs(dx) < 8 || Math.abs(dx) <= Math.abs(dy))) return;
    const direction = dx < 0 ? 1 : -1;
    if (!canTurn(direction)) {
      resetLeaf(gesture.leaf, false);
      gesture.leaf = null; gesture.dragging = false; gesture.dx = 0; gesture.direction = 0;
      frame.classList.remove("is-swiping");
      clearPreview();
      return;
    }
    if (gesture.direction !== direction) {
      resetLeaf(gesture.leaf, false);
      clearPreview();
      gesture.leaf = getLeaf(direction);
      gesture.direction = direction;
      showPreview(direction);
    }
    gesture.dragging = true;
    gesture.dx = dx;
    frame.classList.add("is-swiping");
    if (event.cancelable) event.preventDefault();
    if (!animationFrame) animationFrame = requestAnimationFrame(paint);
  });
  function finish(event, cancelled = false) {
    if (!gesture || gesture.id !== event.pointerId) return;
    if (animationFrame) { cancelAnimationFrame(animationFrame); animationFrame = 0; paint(); }
    const active = gesture;
    gesture = null;
    frame.classList.remove("is-swiping");
    const threshold = Math.min(90, Math.max(45, frame.clientWidth * 0.08));
    if (!cancelled && active.dragging && Math.abs(active.dx) >= threshold && canTurn(active.direction)) turn(active.direction, active.leaf);
    else { resetLeaf(active.leaf); clearPreview(); }
  }
  frame.addEventListener("pointerup", (event) => finish(event));
  frame.addEventListener("pointercancel", (event) => finish(event, true));
  frame.addEventListener("lostpointercapture", (event) => finish(event, true));
}
