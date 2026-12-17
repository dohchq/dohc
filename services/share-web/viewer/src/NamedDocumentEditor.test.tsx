import { LIVE_CONNECTION_LIMIT_MESSAGES } from "@dohc/live-session-contract/live-connection";
// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import type { NamedLiveBrowserState } from "@dohc/ydoc-projection/named-live-browser-transport";
import type { RemovedText, UnsentText } from "@dohc/ydoc-projection/removed-text";
import { NamedDocumentEditor } from "./NamedDocumentEditor";

let container: HTMLDivElement, root: Root;
function session(markdown: string, reported: Partial<NamedLiveBrowserState> = {}) {
  const doc = markdownToYDoc(markdown);
  let state: NamedLiveBrowserState = {
    status: "live",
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
    holds: true,
    ...reported,
  };
  const removed = new Set<(removed: RemovedText) => void>();
  const listeners = new Set<(state: NamedLiveBrowserState) => void>();
  const value = {
    id: doc.guid,
    doc,
    state: () => state,
    subscribe(listener: (state: NamedLiveBrowserState) => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    report(next: Partial<NamedLiveBrowserState>) {
      state = { ...state, ...next };
      for (const listener of listeners) listener(state);
    },
    onRemovedText(listener: (value: RemovedText) => void) {
      removed.add(listener);
      return () => void removed.delete(listener);
    },
    unsent: null as UnsentText | null,
    unsentText: (): UnsentText | null => value.unsent,
    remove(text: string) {
      for (const listener of removed) listener({ text, clients: new Set([value.doc.clientID]) });
    },
    close: vi.fn(),
    reconnect: vi.fn(async () => {}),
    disconnect: vi.fn(),
    seed: vi.fn(() => false),
    edit: (change: () => void): boolean => {
      value.doc.transact(change);
      return true;
    },
  };
  return value;
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it("says the owner removed the reader's access, and offers no retry", async () => {
  const live = session("Body");
  const removed: NamedLiveBrowserState = {
    ...live.state(),
    status: "disconnected",
    reason: "access-removed",
  };
  await act(async () =>
    root.render(
      <NamedDocumentEditor
        session={{ ...live, state: () => removed }}
        path="docs/a.md"
        onState={() => {}}
      />,
    ),
  );
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    "The owner removed your access.",
  );
  expect(container.querySelector("button")).toBeNull();
});

it.each(Object.entries(LIVE_CONNECTION_LIMIT_MESSAGES))(
  "shows the %s refusal in named and link editors",
  async (code, message) => {
    const live = session("Body"),
      unavailable = { ...live.state(), status: "disconnected" as const, reason: code };
    for (const link of [false, true]) {
      await act(async () =>
        root.render(
          <NamedDocumentEditor
            session={{ ...live, state: () => unavailable }}
            path="docs/a.md"
            link={link}
            onState={() => {}}
          />,
        ),
      );
      expect(container.querySelector('[role="status"]')?.textContent).toBe(message);
      expect(container.querySelector("button")?.textContent).toBe("Try again");
    }
  },
);

function quote() {
  container
    .querySelector<HTMLButtonElement>('[role="toolbar"] button[aria-label="Quote"]')!
    .click();
}

it("takes no edit from an editor still on the document the session left", async () => {
  const live = session("Old text");
  const replaced = live.doc,
    successor = markdownToYDoc("New text");
  await act(async () =>
    root.render(<NamedDocumentEditor session={live} path="docs/a.md" onState={() => {}} />),
  );
  live.doc = successor;
  await act(async () => quote());
  expect(yDocToMarkdown(replaced)).not.toContain(">");
  expect(yDocToMarkdown(successor)).not.toContain(">");
});
