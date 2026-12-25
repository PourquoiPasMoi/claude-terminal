/**
 * A row that scrolls sideways: the mouse wheel moves it while the pointer is
 * over it, and its edges fade where there is more.
 */

import "./sidescroll.css";

const calm = () => document.body.classList.contains("ic-calm") || matchMedia("(prefers-reduced-motion: reduce)").matches;

/** `area` is what the wheel works over, when that is more than the row itself. */
export function sideScroll(row: HTMLElement, area: HTMLElement = row): void {
  row.classList.add("side-scroll");
  /** Where a smooth scroll is heading, so quick turns of the wheel add up. */
  let target: number | null = null;
  let settle = 0;

  area.addEventListener(
    "wheel",
    (event) => {
      const max = row.scrollWidth - row.clientWidth;
      if (max <= 0 || event.ctrlKey) return;
      const turned = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      const by = event.deltaMode === 1 ? turned * 40 : turned;
      const from = target ?? row.scrollLeft;
      const to = Math.max(0, Math.min(max, from + by));
      // At the end already: the wheel goes on to whatever is behind.
      if (Math.abs(to - from) < 1) return;
      event.preventDefault();
      event.stopPropagation();
      target = to;
      row.scrollTo({ left: to, behavior: calm() ? "auto" : "smooth" });
      window.clearTimeout(settle);
      settle = window.setTimeout(() => (target = null), 250);
    },
    { passive: false },
  );

  const edges = () => {
    row.classList.toggle("fade-left", row.scrollLeft > 1);
    row.classList.toggle("fade-right", row.scrollLeft + row.clientWidth < row.scrollWidth - 1);
  };
  row.addEventListener("scroll", edges, { passive: true });
  new ResizeObserver(edges).observe(row);
  new MutationObserver(edges).observe(row, { childList: true });
}
