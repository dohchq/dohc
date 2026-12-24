// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import type { NamedLiveBrowserState } from "@dohc/ydoc-projection/named-live-browser-transport";
import { NamedDocumentEditor } from "./NamedDocumentEditor";

let container: HTMLDivElement, root: Root;
function session(markdown: string) {
  const doc = markdownToYDoc(markdown);
  const state: NamedLiveBrowserState = {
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
  };
  const value = {
    id: doc.guid,
    doc,
    state: () => state,
    subscribe: () => () => {},
    onRemovedText: () => () => {},
    unsentText: () => null,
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
