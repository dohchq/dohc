import { LIVE_CONNECTION_LIMIT_MESSAGES } from "@dohc/live-session-contract/live-connection";
// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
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

it("shows text someone else's change removed, copies all of it, and lets the person dismiss it", async () => {
  const live = session("Body");
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  await act(async () =>
    root.render(<NamedDocumentEditor session={live} path="docs/a.md" link onState={() => {}} />),
  );
  expect(container.querySelector('[data-testid="removed-text-notice"]')).toBeNull();

  const long = `${"word ".repeat(100)}end`;
  await act(async () => live.remove(long));
  const notice = container.querySelector('[data-testid="removed-text-notice"]')!;
  expect(notice.getAttribute("role")).toBe("alert");
  expect(notice.querySelector("blockquote")!.textContent).toBe(`${long.slice(0, 280)}…`);
  expect(notice.textContent).toContain(`And ${long.length - 280} more characters.`);
  expect(notice.textContent).toContain("The file's owner keeps a copy in History.");

  const button = (name: string) =>
    [...notice.querySelectorAll("button")].find((element) => element.textContent === name)!;
  await act(async () => button("Copy text").click());
  expect(writeText).toHaveBeenCalledWith(long);
  expect(button("Copied")).toBeDefined();

  await act(async () => button("Dismiss").click());
  expect(container.querySelector('[data-testid="removed-text-notice"]')).toBeNull();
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

const textbox = () => container.querySelector<HTMLElement>('[role="textbox"]');
const unwrittenNotice = () => container.querySelector('[data-testid="unwritten-notice"]');
const pressEnter = () =>
  textbox()!.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
  );

it("names a stopped session's draft only when it has unsent edits, and offers the page's reopen when it has none", async () => {
  const live = session("Body"),
    onReopen = vi.fn(),
    band = document.createElement("div");
  await act(async () =>
    root.render(<NamedDocumentEditor session={live} path="docs/a.md" onState={() => {}} />),
  );
  await act(async () => live.report({ status: "quarantined", reason: "binding-changed" }));
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Editing stopped.");
  await act(async () => live.report({ unsent: true }));
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    "Editing stopped. Review your draft before opening the current file.",
  );
  await act(async () =>
    root.render(
      <NamedDocumentEditor
        session={live}
        path="docs/a.md"
        bandSlot={band}
        onReopen={onReopen}
        onState={() => {}}
      />,
    ),
  );
  // Unsent edits keep their own way back, so the band offers no reopen.
  expect(band.querySelector("button")).toBeNull();
  await act(async () => live.report({ unsent: false }));
  expect(band.querySelector('[role="status"]')?.textContent).toBe("Editing stopped.");
  await act(async () => band.querySelector("button")!.click());
  expect(band.querySelector("button")?.textContent).toBe("Try again");
  expect(onReopen).toHaveBeenCalledOnce();
});

it("mounts the editor on a note its host gave the page before the first sync", async () => {
  const live = session("Body", { status: "connecting", holds: true });
  await act(async () =>
    root.render(<NamedDocumentEditor session={live} path="docs/a.md" onState={() => {}} />),
  );
  expect(textbox()?.textContent).toBe("Body");
});

it("edits a note in format 2 from the toolbar", async () => {
  const live = session("Packing list");
  await act(async () =>
    root.render(<NamedDocumentEditor session={live} path="docs/a.md" onState={() => {}} />),
  );
  expect(textbox()?.textContent).toBe("Packing list");
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[role="toolbar"] button[aria-label="Quote"]')!
      .click(),
  );
  expect(yDocToMarkdown(live.doc)).toContain("> Packing list");
  expect(unwrittenNotice()).toBeNull();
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

async function overtaken() {
  const live = session("Zero\n\nOne");
  live.doc.getText("sequence").delete(0, 1);
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(live.doc));
  const seen = Y.encodeStateVector(peer);
  peer.getText("sequence").insert(peer.getText("sequence").length, "!");
  const fromPeer = Y.encodeStateAsUpdate(peer, seen);
  await act(async () =>
    root.render(<NamedDocumentEditor session={live} path="docs/a.md" onState={() => {}} />),
  );
  let delivered = false;
  live.doc.on("update", () => {
    if (delivered) return;
    delivered = true;
    Y.applyUpdate(live.doc, fromPeer);
  });
  await act(async () => pressEnter());
  expect(delivered).toBe(true);
  return live;
}

it("takes the editor and its notice down when the note turns out to be in format 1, and says it is rebuilt", async () => {
  const live = await overtaken();
  expect(unwrittenNotice()).not.toBeNull();
  await act(async () => live.doc.getMap("meta").set("schemaVersion", 1));
  expect(textbox()).toBeNull();
  expect(unwrittenNotice()).toBeNull();
  expect(container.querySelector('[role="toolbar"]')).toBeNull();
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    "Live editing is off because this file uses an old note format. It is rebuilt the next time its owner opens it in dohc.",
  );
  expect(container.querySelector("button")).toBeNull();
});
