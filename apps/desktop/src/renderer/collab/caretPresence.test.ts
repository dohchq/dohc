// @vitest-environment jsdom
import { ACTOR_HUES } from "@dohc/workspace-contracts/actor-presentation";
import { describe, expect, it } from "vitest";
import { caretRender, caretSelectionRender } from "./caretPresence";

describe("caretRender", () => {
  it("draws the name in the person's face hue", () => {
    const caret = caretRender({ name: "Sam", paletteSlot: 2 });
    const label = caret.querySelector(".collaboration-carets__label") as HTMLElement;
    expect(caret.className).toBe("collaboration-carets__caret");
    expect(caret.style.borderColor).toBe(`var(--dohc-hue-${ACTOR_HUES[2]})`);
    expect(label.style.backgroundColor).toBe(`var(--dohc-hue-${ACTOR_HUES[2]})`);
    expect(label.textContent).toBe("Sam");
  });

  it("falls back to the muted neutral without a slot, and ignores color", () => {
    for (const user of [{ name: "Sam" }, { name: "Sam", paletteSlot: 99, color: "#ffa500" }]) {
      expect(caretRender(user).style.borderColor).toBe("var(--dohc-muted)");
    }
  });

  it("renders a hostile name as text", () => {
    const caret = caretRender({ name: "<img src=x onerror=alert(1)>", paletteSlot: 0 });
    expect(caret.querySelector("img")).toBeNull();
  });
});

describe("caretSelectionRender", () => {
  it("tints with the face hue and sets no class or text color", () => {
    const attrs = caretSelectionRender({ name: "Sam", paletteSlot: 1 });
    expect(attrs).toEqual({
      nodeName: "span",
      style: `background-color: color-mix(in srgb, var(--dohc-hue-${ACTOR_HUES[1]}) 15%, transparent)`,
    });
  });

  it("tints with the muted neutral without a slot", () => {
    expect(caretSelectionRender({}).style).toContain("var(--dohc-muted) 15%");
  });
});
