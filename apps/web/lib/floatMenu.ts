import type { RefObject } from "react";

/**
 * Ref for a row menu (its parent is the button that opens it). The menu floats above the page,
 * so a table can scroll sideways without cutting the menu off.
 */
export const floatMenu = (out?: RefObject<HTMLDivElement | null>) => (el: HTMLDivElement | null) => {
  if (out) out.current = el;
  const anchor = el?.parentElement;
  if (!el || !anchor) return;
  const place = () => {
    const a = anchor.getBoundingClientRect();
    const below = window.innerHeight - a.bottom - 12;
    const up = below < el.offsetHeight && a.top > below;
    Object.assign(el.style, {
      position: "fixed",
      margin: "0",
      bottom: "auto",
      right: "auto",
      top: `${Math.max(8, up ? a.top - el.offsetHeight - 4 : a.bottom + 4)}px`,
      left: `${Math.max(8, Math.min(a.right - el.offsetWidth, window.innerWidth - el.offsetWidth - 8))}px`,
    });
  };
  place();
  window.addEventListener("scroll", place, true);
  window.addEventListener("resize", place);
  return () => {
    if (out) out.current = null;
    window.removeEventListener("scroll", place, true);
    window.removeEventListener("resize", place);
  };
};
