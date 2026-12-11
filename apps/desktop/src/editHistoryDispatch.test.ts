// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchEditHistory } from "./editHistoryDispatch";
import { onEditHistory } from "./renderer/editHistory";

function focused(html: string): HTMLElement {
  document.body.innerHTML = html;
  const element = document.body.firstElementChild as HTMLElement;
  element.focus();
  return element;
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("Edit > Undo from the menu", () => {
  it("leaves Chromium's own undo to a field that takes text, or a frame", () => {
    focused(`<input type="text" />`);
    expect(dispatchEditHistory("undo", document)).toBe(true);
    focused(`<textarea></textarea>`);
    expect(dispatchEditHistory("redo", document)).toBe(true);
    focused(`<iframe></iframe>`);
    expect(dispatchEditHistory("undo", document)).toBe(true);
  });

  // Chromium's undo there would undo the last typing in a page the person is not in.
  it("runs no Chromium undo where nothing takes it and no field has focus", () => {
    focused(`<button>Files</button>`);
    expect(dispatchEditHistory("undo", document)).toBe(false);
    focused(`<input type="checkbox" />`);
    expect(dispatchEditHistory("redo", document)).toBe(false);
    document.body.innerHTML = "";
    expect(dispatchEditHistory("undo", document)).toBe(false);
  });

  it("runs no Chromium undo when the focused surface took it", () => {
    const field = focused(`<input type="text" />`);
    field.addEventListener("dohc-undo", (event) => event.preventDefault());
    expect(dispatchEditHistory("undo", document)).toBe(false);
  });

  it("reaches a surface's history from a checkbox inside it", () => {
    document.body.innerHTML = `<section><input type="checkbox" /><input type="text" /></section>`;
    const run = vi.fn(() => true);
    const stop = onEditHistory(document.querySelector("section")!, run);
    try {
      (document.querySelector('[type="checkbox"]') as HTMLElement).focus();
      expect(dispatchEditHistory("undo", document)).toBe(false);
      expect(run).toHaveBeenCalledWith("undo");
      (document.querySelector('[type="text"]') as HTMLElement).focus();
      expect(dispatchEditHistory("undo", document)).toBe(true);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });
});
