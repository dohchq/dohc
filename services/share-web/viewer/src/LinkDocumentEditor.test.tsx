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
const panel = () => container.querySelector('aside[aria-label="Draft recovery"]');
function unloadWarns() {
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  return unload.defaultPrevented;
}
async function opened() {
  const f = fixture(),
    onClose = vi.fn();
  vi.mocked(openLinkDocument).mockResolvedValue(f.session);
  await render(true, onClose);
  await settle(() => container.querySelector('[role="textbox"]') !== null);
  return { ...f, onClose };
}

const stopped: Partial<NamedLiveBrowserState>[] = [
  { status: "quarantined", reason: "pending-update-limit", pendingUpdates: 0, unsent: true },
  { status: "quarantined", reason: "provenance-refused", pendingUpdates: 1 },
  { status: "disconnected", reason: "authority-unavailable", pendingUpdates: 1 },
  { status: "disconnected", reason: "paused", pendingUpdates: 1 },
  { status: "disconnected", reason: "live-stopped", pendingUpdates: 1 },
  { status: "closed", reason: null, pendingUpdates: 1 },
];
it.each(stopped)(
  "shows the draft panel when editing stopped ($status, $reason) with a change the page will not send",
  async (state) => {
    const f = await opened();
    await act(async () => f.update(state));
    expect(panel()?.textContent).toContain("Review your draft");
    expect(panel()?.textContent).toContain("Open current file");
  },
);
it("opens the current file and leaves without asking when editing stopped with nothing typed", async () => {
  const f = await opened(),
    next = fixture();
  vi.mocked(openLinkDocument).mockResolvedValue(next.session);
  // The owner renamed the note, so the page stopped, but every edit had reached it.
  await act(async () => f.update({ status: "quarantined", reason: "binding-changed" }));
  await act(async () => f.unsent(null));
  expect(panel()?.textContent).toContain("Nothing you typed is waiting to be saved.");
  expect(unloadWarns()).toBe(false);
  await click("Done");
  expect(f.onClose).toHaveBeenCalledOnce();
  await click("Open current file");
  expect(container.querySelector("dialog")?.open).not.toBe(true);
  await settle(() => next.session.reconnect.mock.calls.length === 1);
  expect(f.session.close).toHaveBeenCalled();
});

it("shows the draft panel when access ends while a change is still saving", async () => {
  const f = await opened();
  await act(async () => f.update({ pendingUpdates: 1 }));
  await render(false, f.onClose);
  expect(f.session.close).toHaveBeenCalled();
  expect(panel()?.textContent).toContain("exist only in this tab");
  expect(container.textContent).not.toContain("Open current file");
  expect(unloadWarns()).toBe(true);
});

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
it("retires a late open response when access changes during authorization", async () => {
  const f = fixture();
  let release!: (value: typeof f.session) => void;
  vi.mocked(openLinkDocument).mockImplementation(
    () =>
      new Promise((done) => {
        release = done;
      }),
  );
  await render(true);
  await render(false);
  await act(async () => release(f.session));
  expect(f.session.close).toHaveBeenCalledOnce();
  expect(f.session.reconnect).not.toHaveBeenCalled();
  expect(container.querySelector('[role="textbox"]')).toBeNull();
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
