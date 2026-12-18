// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { dispatchEditHistory } from "./editHistoryDispatch";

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
});
