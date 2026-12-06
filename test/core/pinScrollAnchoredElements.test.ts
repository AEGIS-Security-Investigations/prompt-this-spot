import { afterEach, describe, expect, it } from "bun:test";
import { pinScrollAnchoredElements } from "../../src/core/pinScrollAnchoredElements";

const ANCHOR_ATTR = "data-prompt-this-spot-anchor";

const scrollPage = (x: number, y: number) => {
  Object.defineProperty(window, "scrollX", { value: x, configurable: true });
  Object.defineProperty(window, "scrollY", { value: y, configurable: true });
};

afterEach(() => {
  document.body.innerHTML = "";
  scrollPage(0, 0);
});

const pinAndClone = (scope?: Element) => {
  const pins = pinScrollAnchoredElements(
    document,
    (element) => Boolean(element.closest("[data-inspect-ignore]")),
    { x: 0, y: 0 },
    scope
  );
  const clone = document.body.cloneNode(true) as HTMLElement;
  pins.apply(clone);
  pins.release();
  return clone;
};

const byId = (id: string) => {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`No #${id} in the fixture`);
  }
  return element;
};

/** True while the tool has switched `element` out of sticky to measure it. */
const isStatic = (element: HTMLElement) => element.style.position === "static";

/**
 * Stand in for the browser's layout, which the test DOM doesn't have:
 * `place` returns where `element` is drawn given the page's current styles.
 */
const layout = (
  element: HTMLElement,
  place: () => { top: number; left?: number }
) => {
  element.getBoundingClientRect = () => {
    const { top, left = 0 } = place();
    return {
      top,
      left,
      right: left,
      bottom: top,
      width: 0,
      height: 0,
      x: left,
      y: top,
      toJSON: () => ({}),
    };
  };
};

describe("pinScrollAnchoredElements", () => {
  it("moves a viewport-fixed bar down by the page scroll in the copy", () => {
    document.body.innerHTML =
      '<div id="bar" style="position: fixed; top: 10px; left: 20px; bottom: 0"></div>';
    scrollPage(0, 500);

    const clone = pinAndClone();
    const bar = clone.querySelector<HTMLElement>("#bar");

    expect(bar?.style.top).toBe("510px");
    expect(bar?.style.left).toBe("20px");
    expect(bar?.style.bottom).toBe("auto");
    // The live page is left exactly as it was.
    const live = document.getElementById("bar");
    expect(live?.hasAttribute(ANCHOR_ATTR)).toBe(false);
    expect(live?.style.top).toBe("10px");
    expect(bar?.hasAttribute(ANCHOR_ATTR)).toBe(false);
  });

  it("leaves a fixed element inside a transformed container alone", () => {
    // A transform makes the container, not the viewport, its containing
    // block, so the page scroll doesn't move it and the copy already agrees.
    document.body.innerHTML =
      '<div style="transform: translateX(10px)"><div id="bar" style="position: fixed; top: 10px; left: 0"></div></div>';
    scrollPage(0, 500);

    const bar = pinAndClone().querySelector<HTMLElement>("#bar");

    expect(bar?.style.top).toBe("10px");
  });

  it("does nothing when the page isn't scrolled", () => {
    document.body.innerHTML =
      '<div id="bar" style="position: fixed; top: 10px; left: 0"></div>';

    const bar = pinAndClone().querySelector<HTMLElement>("#bar");

    expect(bar?.style.top).toBe("10px");
    expect(bar?.hasAttribute(ANCHOR_ATTR)).toBe(false);
  });

  it("skips the tool's own chrome", () => {
    document.body.innerHTML =
      '<div data-inspect-ignore><div id="bar" style="position: fixed; top: 10px; left: 0"></div></div>';
    scrollPage(0, 500);

    const bar = pinAndClone().querySelector<HTMLElement>("#bar");

    expect(bar?.style.top).toBe("10px");
  });

  it("pins a stuck sticky header where it is drawn and restores the live page", () => {
    document.body.innerHTML =
      '<div><div id="head" style="position: sticky; top: 0"></div><div>Rows</div></div>';
    const head = byId("head");
    // Stuck at the top of the screen; its slot in the flow is 400px above.
    layout(head, () => ({ top: isStatic(head) ? -400 : 0 }));

    const copy = pinAndClone().querySelector<HTMLElement>("#head");

    expect(copy?.style.position).toBe("relative");
    expect(copy?.style.top).toBe("400px");
    expect(copy?.style.left).toBe("0px");
    expect(head.style.getPropertyValue("position")).toBe("sticky");
    expect(head.style.getPropertyPriority("position")).toBe("");
  });

  it("puts back an important inline position, and leaves none where there was none", () => {
    document.body.innerHTML =
      '<style>.stuck { position: sticky; top: 0 }</style><div id="a" style="position: sticky !important; top: 0"></div><div id="b" class="stuck"></div>';
    const a = byId("a");
    const b = byId("b");
    layout(a, () => ({ top: isStatic(a) ? -50 : 0 }));
    layout(b, () => ({ top: isStatic(b) ? -60 : 0 }));

    const clone = pinAndClone();

    expect(clone.querySelector<HTMLElement>("#a")?.style.top).toBe("50px");
    expect(clone.querySelector<HTMLElement>("#b")?.style.top).toBe("60px");
    expect(a.style.getPropertyValue("position")).toBe("sticky");
    expect(a.style.getPropertyPriority("position")).toBe("important");
    expect(b.style.getPropertyValue("position")).toBe("");
    expect(b.hasAttribute("style")).toBe(false);
  });

  it("measures sibling sticky cells together, not one layout per cell", () => {
    // A coverage footer: one sticky cell per day, stuck to the bottom.
    const ids = Array.from({ length: 12 }, (_, index) => `cell-${index}`);
    document.body.innerHTML = ids
      .map((id) => `<div id="${id}" style="position: sticky; bottom: 0"></div>`)
      .join("");
    const cells = ids.map(byId);
    const allSwitchedAtRead: boolean[] = [];
    for (const cell of cells) {
      layout(cell, () => {
        if (isStatic(cell)) {
          allSwitchedAtRead.push(cells.every(isStatic));
        }
        return { top: isStatic(cell) ? 900 : 600 };
      });
    }

    const clone = pinAndClone();

    // Every cell was already switched when the first one was read, so the
    // page was laid out once for all of them.
    expect(allSwitchedAtRead).toEqual(cells.map(() => true));
    for (const id of ids) {
      expect(clone.querySelector<HTMLElement>(`#${id}`)?.style.top).toBe(
        "-300px"
      );
    }
    expect(cells.every((cell) => cell.style.position === "sticky")).toBe(true);
  });

  it("measures a sticky cell inside a sticky header against the header as drawn", () => {
    // The header is stuck 500px down the page; inside it, the first column
    // is stuck 40px to the right.
    document.body.innerHTML =
      '<div id="header" style="position: sticky; top: 0"><div id="label" style="position: sticky; left: 0"></div></div>';
    const header = byId("header");
    const label = byId("label");
    layout(header, () => ({ top: isStatic(header) ? -500 : 0 }));
    layout(label, () => ({
      top: isStatic(header) ? -500 : 0,
      left: isStatic(label) ? 0 : 40,
    }));

    const clone = pinAndClone();

    expect(clone.querySelector<HTMLElement>("#header")?.style.top).toBe(
      "500px"
    );
    // The copied header already carries the label down with it, so the
    // label keeps only its own sideways shift.
    const copy = clone.querySelector<HTMLElement>("#label");
    expect(copy?.style.top).toBe("0px");
    expect(copy?.style.left).toBe("40px");
  });

  it("only reads elements inside the copied part of the page", () => {
    document.body.innerHTML =
      '<div id="outside" style="position: sticky; top: 0"></div><section id="part"><div id="head" style="position: sticky; top: 0"></div></section>';
    const outside = byId("outside");
    const head = byId("head");
    let outsideReads = 0;
    layout(outside, () => {
      outsideReads++;
      return { top: 0 };
    });
    layout(head, () => ({ top: isStatic(head) ? -80 : 0 }));

    const clone = pinAndClone(byId("part"));

    expect(outsideReads).toBe(0);
    expect(clone.querySelector<HTMLElement>("#head")?.style.top).toBe("80px");
    expect(clone.querySelector<HTMLElement>("#outside")?.style.position).toBe(
      "sticky"
    );
  });

  it("leaves one unreadable sticky element unpinned and still restores it", () => {
    document.body.innerHTML =
      '<div id="broken" style="position: sticky; top: 0"></div><div id="fine" style="position: sticky; top: 0"></div>';
    const broken = byId("broken");
    const fine = byId("fine");
    layout(broken, () => {
      if (isStatic(broken)) {
        throw new Error("unreadable");
      }
      return { top: 0 };
    });
    layout(fine, () => ({ top: isStatic(fine) ? -70 : 0 }));

    const clone = pinAndClone();

    expect(clone.querySelector<HTMLElement>("#broken")?.style.position).toBe(
      "sticky"
    );
    expect(clone.querySelector<HTMLElement>("#fine")?.style.top).toBe("70px");
    expect(broken.style.position).toBe("sticky");
    expect(fine.style.position).toBe("sticky");
  });

  it("lifts an un-indexed header over the rows scrolled under it", () => {
    document.body.innerHTML =
      // The test DOM reports an unset z-index as "", where a browser says
      // "auto", so the fixture spells it out.
      '<div id="panel" style="overflow: auto"><div id="head" style="position: sticky; top: 0; z-index: auto"></div></div>';
    const panel = byId("panel");
    const head = byId("head");
    Object.defineProperty(panel, "scrollTop", {
      value: 300,
      configurable: true,
    });
    layout(head, () => ({ top: isStatic(head) ? -300 : 0 }));

    const clone = pinAndClone();

    expect(clone.querySelector<HTMLElement>("#head")?.style.zIndex).toBe("1");
    expect(clone.querySelector<HTMLElement>("#panel")?.style.isolation).toBe(
      "isolate"
    );
  });
});
