"use client";

/** Temporary marker linking a live element to its copy in the rendered clone. */
const ANCHOR_ATTR = "data-prompt-this-spot-anchor";

/** Inline styles to force onto one element's copy. */
type StyleOverrides = Record<string, string>;

/**
 * Computed values that make an element the containing block for its `fixed`
 * descendants, so they no longer track the viewport.
 */
const createsFixedContainingBlock = (style: CSSStyleDeclaration): boolean => {
  const isSet = (value: string | undefined) =>
    Boolean(value && value !== "none");
  return (
    isSet(style.transform) ||
    isSet(style.perspective) ||
    isSet(style.filter) ||
    isSet(style.backdropFilter) ||
    /\b(paint|layout|strict|content)\b/.test(style.contain) ||
    /\b(transform|perspective|filter)\b/.test(style.willChange)
  );
};

/**
 * True when a `fixed` element is positioned against the viewport, which is the
 * only case the page's scroll offset moves it.
 */
const isViewportAnchored = (element: Element): boolean => {
  const root = element.ownerDocument.documentElement;
  const view = element.ownerDocument.defaultView;
  if (!view) {
    return false;
  }
  for (
    let ancestor = element.parentElement;
    ancestor && ancestor !== root;
    ancestor = ancestor.parentElement
  ) {
    if (createsFixedContainingBlock(view.getComputedStyle(ancestor))) {
      return false;
    }
  }
  return true;
};

/** A sticky element found by the read pass, waiting to be measured. */
interface StickyCandidate {
  element: HTMLElement;
  /** Its box as drawn now, pushed by the current scroll. */
  stuck: DOMRect;
  /** How many sticky elements it sits inside (0 for none). */
  depth: number;
  /**
   * The scrolled panel to isolate when the element is lifted over the rows
   * scrolled under it, or null when no lift is needed.
   */
  scroller: Element | null;
  /** Filled in by {@link measureStickyShifts}; absent when unreadable. */
  shift?: { top: number; left: number };
}

/**
 * How far each sticky element has been pushed from its place in the flow by
 * the current scroll. Read by switching it to `static` for one synchronous
 * layout, which the browser never paints.
 *
 * The elements are switched together, one nesting depth at a time, so the
 * page is laid out once per depth rather than twice per element. On a large
 * page a single layout can take most of a second, and switching sticky
 * elements one by one froze the tab for most of a minute on a grid with a few
 * dozen sticky cells.
 *
 * Batching gives the same answer as measuring each element alone. A sticky box
 * keeps its slot in the flow and its offset moves only its own descendants,
 * so elements at the same depth (none inside another) can't move each other,
 * and every sticky element around them is still stuck while they are read,
 * just as it was when each one was measured on its own.
 */
const measureStickyShifts = (candidates: StickyCandidate[]): void => {
  const byDepth = new Map<number, StickyCandidate[]>();
  for (const candidate of candidates) {
    const level = byDepth.get(candidate.depth);
    if (level) {
      level.push(candidate);
    } else {
      byDepth.set(candidate.depth, [candidate]);
    }
  }
  const depths = [...byDepth.keys()].sort((a, b) => a - b);
  for (const depth of depths) {
    const level = byDepth.get(depth) ?? [];
    const previous = level.map(({ element }) => ({
      value: element.style.getPropertyValue("position"),
      priority: element.style.getPropertyPriority("position"),
      hadStyleAttribute: element.hasAttribute("style"),
    }));
    try {
      for (const { element } of level) {
        element.style.setProperty("position", "static", "important");
      }
      for (const candidate of level) {
        try {
          const inFlow = candidate.element.getBoundingClientRect();
          candidate.shift = {
            top: candidate.stuck.top - inFlow.top,
            left: candidate.stuck.left - inFlow.left,
          };
        } catch {
          // One unreadable node is left unpinned; the rest still are.
        }
      }
    } finally {
      level.forEach(({ element }, index) => {
        const { value, priority, hadStyleAttribute } = previous[index] ?? {
          value: "",
          priority: "",
          hadStyleAttribute: true,
        };
        if (value) {
          element.style.setProperty("position", value, priority);
        } else {
          element.style.removeProperty("position");
          // Leave no empty `style=""` behind on an element that had none.
          // Chrome writes the attribute lazily after a style change, and
          // removing it before anything has read it does nothing, so the
          // check reads it first.
          if (!hadStyleAttribute && element.getAttribute("style") === "") {
            element.removeAttribute("style");
          }
        }
      });
    }
  }
};

/** How many already-found sticky elements enclose `element`. */
const stickyDepth = (
  element: Element,
  depths: ReadonlyMap<Element, number>
): number => {
  for (
    let ancestor = element.parentElement;
    ancestor;
    ancestor = ancestor.parentElement
  ) {
    const depth = depths.get(ancestor);
    if (depth !== undefined) {
      return depth + 1;
    }
  }
  return 0;
};

export interface ScrollAnchorPins {
  /** Move each marked element in the clone to where it sits on screen. */
  apply: (clone: Element) => void;
  /** Remove the temporary markers from the live page. */
  release: () => void;
}

/**
 * Keep sticky headers and fixed bars where the user sees them.
 *
 * The screenshot is rendered from a copy of the page laid out as if it were
 * scrolled to the top, because a serialized document has no scroll position.
 * Normal content is unaffected (the crop is in document coordinates), but a
 * `fixed` toolbar or a stuck `sticky` header would be drawn at the top of the
 * document instead of over the content the user is looking at. This records
 * each one's on-screen offset and pins the copy there.
 *
 * `skip` excludes the tool's own chrome, which is filtered out of the render.
 * When only part of the page is copied, `origin` is that part's position in
 * the document, which is where a copied `fixed` element measures from, and
 * `scope` is that part, so nothing outside it is read or switched.
 */
export const pinScrollAnchoredElements = (
  document: Document,
  skip: (element: Element) => boolean,
  /** Document position of the copied subtree's top-left corner. */
  origin: { x: number; y: number } = { x: 0, y: 0 },
  /**
   * The copied subtree. Only elements inside it can appear in the copy, so
   * only they are looked at. Omitted, or `<html>`, means the whole page.
   */
  scope?: Element
): ScrollAnchorPins => {
  const view = document.defaultView;
  const overrides = new Map<string, StyleOverrides>();
  const marked: Element[] = [];
  let next = 0;

  const mark = (element: Element, styles: StyleOverrides) => {
    const existing = element.getAttribute(ANCHOR_ATTR);
    if (existing !== null) {
      Object.assign(overrides.get(existing) ?? {}, styles);
      return;
    }
    const id = String(next++);
    element.setAttribute(ANCHOR_ATTR, id);
    overrides.set(id, { ...styles });
    marked.push(element);
  };

  const pin = (
    position: "fixed" | "relative",
    top: number,
    left: number
  ): StyleOverrides | null =>
    Number.isFinite(top) && Number.isFinite(left)
      ? {
          position,
          top: `${top}px`,
          left: `${left}px`,
          bottom: "auto",
          right: "auto",
        }
      : null;

  if (view) {
    const { scrollX, scrollY } = view;
    // Reads first, then the sticky measurement, then the markers. A marker or
    // a style switch made between two reads makes the browser redo the page's
    // style and layout for the next read, and on a large page each redo costs
    // most of a second.
    const found: (
      | { element: Element; styles: StyleOverrides }
      | StickyCandidate
    )[] = [];
    const stickyDepths = new Map<Element, number>();
    const scanRoot =
      scope && scope !== document.documentElement ? scope : document.body;
    for (const element of scanRoot?.querySelectorAll<HTMLElement>("*") ?? []) {
      if (skip(element)) {
        continue;
      }
      try {
        const style = view.getComputedStyle(element);
        if (style.position === "fixed") {
          const styles =
            (scrollX - origin.x || scrollY - origin.y) &&
            isViewportAnchored(element)
              ? pin(
                  "fixed",
                  Number.parseFloat(style.top) + scrollY - origin.y,
                  Number.parseFloat(style.left) + scrollX - origin.x
                )
              : null;
          if (styles) {
            found.push({ element, styles });
          }
        } else if (style.position === "sticky") {
          const parent = element.parentElement;
          const depth = stickyDepth(element, stickyDepths);
          stickyDepths.set(element, depth);
          found.push({
            element,
            stuck: element.getBoundingClientRect(),
            depth,
            scroller:
              style.zIndex === "auto" &&
              parent &&
              parent !== document.body &&
              (parent.scrollTop || parent.scrollLeft)
                ? parent
                : null,
          });
        }
      } catch {
        // One unreadable node must not abort the screenshot.
      }
    }

    measureStickyShifts(
      found.filter((entry): entry is StickyCandidate => "stuck" in entry)
    );

    // In document order, as the markers were always made, so an element
    // marked twice (a sticky header's panel that is itself pinned) merges
    // its styles the same way.
    for (const entry of found) {
      if (!("stuck" in entry)) {
        mark(entry.element, entry.styles);
        continue;
      }
      const { shift } = entry;
      const styles =
        shift && (shift.top || shift.left)
          ? pin("relative", shift.top, shift.left)
          : null;
      if (!styles) {
        continue;
      }
      if (entry.scroller) {
        // The rows scrolled under a stuck header are shifted with a
        // transform, which paints them over an un-indexed header the live
        // page paints on top. Lift the header, and isolate its panel so the
        // lift can't also raise it over anything outside the panel.
        styles["z-index"] = "1";
        mark(entry.scroller, { isolation: "isolate" });
      }
      mark(entry.element, styles);
    }
  }

  return {
    apply: (clone) => {
      // The copy's root is laid out at the SVG's origin whatever its own
      // position, so only its descendants are moved.
      clone.removeAttribute(ANCHOR_ATTR);
      for (const element of clone.querySelectorAll(`[${ANCHOR_ATTR}]`)) {
        const styles = overrides.get(element.getAttribute(ANCHOR_ATTR) ?? "");
        element.removeAttribute(ANCHOR_ATTR);
        if (!styles || !(element instanceof HTMLElement)) {
          continue;
        }
        for (const [property, value] of Object.entries(styles)) {
          element.style.setProperty(property, value, "important");
        }
      }
    },
    release: () => {
      for (const element of marked) {
        element.removeAttribute(ANCHOR_ATTR);
      }
    },
  };
};
