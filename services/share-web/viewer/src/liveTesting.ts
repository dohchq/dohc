// A live page session without its connection, for the suites that edit a page.
import { vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import type { NamedLiveBrowserState } from "@dohc/ydoc-projection/named-live-browser-transport";

export const initialLiveState: NamedLiveBrowserState = {
  status: "authorizing",
  reason: null,
  binding: null,
  hostEpoch: null,
  pendingUpdates: 0,
  unsent: false,
  pendingBytes: 0,
  lastApplied: null,
  membership: null,
  typingStopped: false,
  typingAhead: false,
  holds: false,
};

export function liveSession() {
  const doc = markdownToYDoc("Leave at nine."),
    listeners = new Set<(value: NamedLiveBrowserState) => void>();
  let state: NamedLiveBrowserState = { ...initialLiveState };
  const notify = () => {
    for (const listener of listeners) listener(state);
  };
  const session = {
    doc,
    state: () => state,
    subscribe(listener: (value: NamedLiveBrowserState) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onRemovedText: vi.fn(() => () => {}),
    close: vi.fn(),
    reconnect: vi.fn(async () => {
      state = { ...state, status: "live", holds: true };
      notify();
    }),
    disconnect: vi.fn(),
    // An edit that has not reached the workspace yet.
    type(text: string) {
      const sequence = doc.getText("sequence"),
        paragraph = new Y.XmlElement<Record<string, string | string[]>>("block");
      paragraph.setAttribute("type", "paragraph");
      paragraph.setAttribute("path", []);
      doc.transact(() => {
        sequence.insertEmbed(sequence.length, paragraph);
        sequence.insert(sequence.length, text);
      });
      state = { ...state, pendingUpdates: 1, unsent: true };
      notify();
    },
    // The workspace has everything typed so far.
    saved() {
      state = { ...state, pendingUpdates: 0, unsent: false };
      notify();
    },
    // The connection drops or the session stops taking changes.
    drop(status: NamedLiveBrowserState["status"], reason = state.reason) {
      state = { ...state, status, reason };
      notify();
    },
    edit(change: () => void) {
      if (state.status !== "live") return false;
      change();
      return true;
    },
  };
  return session;
}
