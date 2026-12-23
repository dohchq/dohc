// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { hasBlockingModal, modalFocusableElements, trapModalTabKey } from "./modalFocus";

afterEach(() => document.body.replaceChildren());

function dialogWith(markup: string): HTMLDivElement {
  const dialog = document.createElement("div");
  dialog.tabIndex = -1;
  dialog.innerHTML = markup;
  document.body.append(dialog);
  return dialog;
}

describe("modal focus with native summaries", () => {
  it.each([false, true])(
    "wraps from the first summary to the last enabled action and back (approval enabled: %s)",
    (approvalEnabled) => {
      const background = document.createElement("button");
      background.textContent = "Delete record";
      document.body.append(background);
      const dialog = dialogWith(`
      <details><summary>4 unchanged fields</summary><p>Saved values</p></details>
      <details><summary>Show migration SQL</summary><pre>SELECT 1</pre></details>
      <input type="checkbox" aria-label="I reviewed this change">
      <button>Review another change</button>
      <button>Discard review</button>
      <button ${approvalEnabled ? "" : "disabled"}>Approve change</button>
    `);
      const [first, second] = dialog.querySelectorAll("summary");
      const checkbox = dialog.querySelector("input")!;
      const [review, discard, approve] = dialog.querySelectorAll("button");
      const last = approvalEnabled ? approve : discard;
      expect(modalFocusableElements(dialog)).toEqual([
        first,
        second,
        checkbox,
        review,
        discard,
        ...(approvalEnabled ? [approve] : []),
      ]);

      // Set the boundary focus explicitly. jsdom does not perform native Tab navigation.
      first!.focus();
      expect(document.activeElement).toBe(first);
      const reverse = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        cancelable: true,
      });
      trapModalTabKey(reverse, dialog);
      expect(reverse.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(last);

      const forward = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
      trapModalTabKey(forward, dialog);
      expect(forward.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(first);

      second!.focus();
      const interior = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        cancelable: true,
      });
      trapModalTabKey(interior, dialog);
      expect(interior.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(second);
    },
  );
});

it("does not count the drawing editor's color rows as a dialog", () => {
  const editor = dialogWith(
    `<div class="color-picker-container" role="dialog" aria-modal="true"></div>`,
  );
  editor.className = "excalidraw";
  expect(hasBlockingModal()).toBe(false);
  // A real dialog of the editor's still counts.
  editor.insertAdjacentHTML("beforeend", `<div role="dialog" aria-modal="true"></div>`);
  expect(hasBlockingModal()).toBe(true);
});
