// Keep phones in single-page mode in either orientation, including when the
// landscape viewport is wider than the usual mobile breakpoint.
export function isPhoneLayout(width, height, userAgent, coarsePointer) {
  return width <= 650 || /iPhone|iPod|Android.*Mobile/i.test(userAgent) || (coarsePointer && Math.min(width, height) <= 650);
}

// Page 0 is an optional image cover; PDF pages remain numbered from 1.
export function spreadStart(page, hasCover) {
  if (hasCover) return page <= 0 ? 0 : page % 2 === 0 ? page - 1 : page;
  return page <= 1 ? 1 : page % 2 ? page - 1 : page;
}

export function pagesFor(page, total, single, hasCover) {
  const minimum = hasCover ? 0 : 1;
  const position = Math.max(minimum, Math.min(total, page));
  if (single) return [position];
  const start = spreadStart(position, hasCover);
  if (start === minimum && (hasCover ? start === 0 : start === 1)) return [null, start];
  return [start, start + 1 <= total ? start + 1 : null];
}

export function adjacentPosition(page, total, single, hasCover, direction) {
  const minimum = hasCover ? 0 : 1;
  const current = Math.max(minimum, Math.min(total, page));
  if (single) return Math.max(minimum, Math.min(total, current + direction));
  const start = spreadStart(current, hasCover);
  const visible = pagesFor(current, total, false, hasCover).filter((value) => value !== null);
  if (direction > 0) {
    if (Math.max(...visible) >= total) return start;
    return start === minimum ? minimum + 1 : start + 2;
  }
  return start <= minimum + 1 ? minimum : start - 2;
}

export function progressPercent(page, total, started) {
  if (!started || !Number.isFinite(total) || total < 1) return 0;
  return Math.max(0, Math.min(100, Math.round((Number(page) || 0) / total * 100)));
}

export function lastVisiblePage(page, total, single, hasCover) {
  return Math.max(...pagesFor(page, total, single, hasCover).filter((value) => value !== null));
}
