// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import {
  namedLiveEditable,
  type NamedLiveBrowserState,
} from "@dohc/ydoc-projection/named-live-browser-transport";
import type { UnsentText } from "@dohc/ydoc-projection/removed-text";
import { LinkDocumentEditor } from "./LinkDocumentEditor";
import { openLinkDocument } from "./linkLive";
import { settle } from "./testing";

vi.mock("./linkLive", () => ({ openLinkDocument: vi.fn() }));
let container: HTMLDivElement, root: Root;
function fixture() {
  const doc = markdownToYDoc("Draft to keep"),
    listeners = new Set<(value: NamedLiveBrowserState) => void>();
  let state: NamedLiveBrowserState = {
    status: "live",
    holds: true,
    reason: null,
    binding: null,
    hostEpoch: null,
    pendingUpdates: 0,
    unsent: false,
    pendingBytes: 0,
    lastApplied: null,
    membership: null,
    typingAhead: false,
    typingStopped: false,
  };
  let unsent: UnsentText | null = { text: " typed here", deletes: false };
  const notify = () => {
    for (const listener of listeners) listener(state);
  };
  const session = {
    id: "link-session",
    doc,
    state: () => state,
    subscribe(listener: (value: NamedLiveBrowserState) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onRemovedText: () => () => {},
    unsentText: () => unsent,
    close: vi.fn(() => {
      state = { ...state, status: "closed" };
      notify();
    }),
    reconnect: vi.fn(async () => {}),
    disconnect: vi.fn(),
    seed: vi.fn(() => false),
    edit(change: () => void) {
      if (!namedLiveEditable(state)) return false;
      change();
      return true;
    },
  };
  return {
    session,
    unsent(value: UnsentText | null) {
      unsent = value;
      notify();
    },
    // Queued edits are unsent; a test names `unsent` itself for edits refused before the queue.
    update(value: Partial<NamedLiveBrowserState>) {
      state = { ...state, unsent: (value.pendingUpdates ?? state.pendingUpdates) > 0, ...value };
      notify();
    },
  };
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = false;
      },
    },
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.resetAllMocks();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});
async function render(available: boolean, onClose = vi.fn()) {
  await act(async () =>
    root.render(
      <LinkDocumentEditor
        discriminator="abcdefghijkl"
        path="docs/a.md"
        available={available}
        onClose={onClose}
      />,
    ),
  );
}
async function click(text: string) {
  const button = [...container.querySelectorAll("button")].find(
    (value) => value.textContent === text,
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

it("retains a quarantined draft after access loss, including updates rejected before they entered the queue", async () => {
  const f = fixture(),
    onClose = vi.fn();
  vi.mocked(openLinkDocument).mockResolvedValue(f.session);
  await render(true, onClose);
  await settle(() => container.querySelector('[role="textbox"]') !== null);
  await act(async () =>
    f.update({
      status: "quarantined",
      pendingUpdates: 0,
      unsent: true,
      reason: "pending-update-limit",
    }),
  );
  await render(false, onClose);
  expect(f.session.close).toHaveBeenCalled();
  expect(container.textContent).toContain("Draft to keep");
  expect(container.textContent).toContain("exist only in this tab");
  expect(container.querySelector('[role="textbox"]')?.getAttribute("contenteditable")).toBe(
    "false",
  );
  expect(container.textContent).not.toContain("Open current file");
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);
  await click("Done");
  expect(onClose).not.toHaveBeenCalled();
  expect(container.querySelector("dialog")?.open).toBe(true);
  await click("Keep reviewing");
  expect(onClose).not.toHaveBeenCalled();
  await click("Done");
  await click("Discard draft and continue");
  expect(onClose).toHaveBeenCalledOnce();
});
it("requires explicit discard before opening a fresh session and never replays the held draft", async () => {
  const first = fixture(),
    next = fixture();
  vi.mocked(openLinkDocument)
    .mockResolvedValueOnce(first.session)
    .mockResolvedValueOnce(next.session);
  await render(true);
  await settle(() => container.querySelector('[role="textbox"]') !== null);
  await act(async () => first.update({ status: "quarantined", pendingUpdates: 1 }));
  await click("Open current file");
  expect(openLinkDocument).toHaveBeenCalledTimes(1);
  await click("Discard draft and continue");
  await settle(() => next.session.reconnect.mock.calls.length === 1);
  expect(first.session.close).toHaveBeenCalled();
  expect(next.session.doc).not.toBe(first.session.doc);
  expect(openLinkDocument).toHaveBeenLastCalledWith(
    "abcdefghijkl",
    "docs/a.md",
    expect.any(AbortSignal),
  );
});
