// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { modalFocusableElements, switchModalRegion, trapModalTabKey } from "./modalFocus";

afterEach(() => document.body.replaceChildren());

function dialogWith(markup: string): HTMLDivElement {
  const dialog = document.createElement("div");
  dialog.tabIndex = -1;
  dialog.innerHTML = markup;
  document.body.append(dialog);
  return dialog;
}

describe("F6 into the toasts", () => {
  it("lands on a toast's first worded action, and on Details when it has no other", () => {
    const dialog = dialogWith("<button>Review change</button>");
    const action = dialog.querySelector("button")!;
    const toasts = document.createElement("div");
    toasts.setAttribute("data-dohc-toasts", "");
    toasts.innerHTML = `
      <div><button>Show more</button><div data-toast-actions><button>Try again</button><button>Details</button></div><button>Close</button></div>
      <div><button>Show more</button><div data-toast-actions><button>Details</button></div><button>Close</button></div>`;
    document.body.append(toasts);
    const f6 = () =>
      switchModalRegion(new KeyboardEvent("keydown", { key: "F6", cancelable: true }), dialog);
    action.focus();
    expect(f6()).toBe(true);
    expect(document.activeElement?.textContent).toBe("Try again");
    toasts.firstElementChild!.remove();
    action.focus();
    expect(f6()).toBe(true);
    expect(document.activeElement?.textContent).toBe("Details");
  });
});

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
