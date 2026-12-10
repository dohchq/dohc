// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import type { NamedLiveBrowserState } from "@dohc/ydoc-projection/named-live-browser-transport";
import type { NamedDocumentSession } from "./NamedDocumentEditor";
import { useLiveNote, type Admission, type LiveNote, type LiveNoteDoor } from "./liveNote";

// The live-note session through its hook, with a door the test answers by hand.

let container: HTMLDivElement, root: Root, note: LiveNote;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function session(text = "Note") {
  const listeners = new Set<(value: NamedLiveBrowserState) => void>();
  let state: NamedLiveBrowserState = {
    status: "authorizing",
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
    holds: false,
  };
  const value = {
    id: crypto.randomUUID(),
    doc: markdownToYDoc(text),
    state: () => state,
    subscribe(listener: (next: NamedLiveBrowserState) => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    reconnect: vi.fn(async () => {}),
    close: vi.fn(() => {
      if (state.status === "closed") return;
      value.report({ status: "closed" });
      listeners.clear();
    }),
    report(next: Partial<NamedLiveBrowserState>) {
      state = { ...state, ...next };
      for (const listener of [...listeners]) listener(state);
    },
  };
  return value;
}
type Session = ReturnType<typeof session>;

/** A door whose asks wait for the test's answer. */
function door() {
  const asks: { signal: AbortSignal; later(code: string): void; answer(value: Admission): void }[] =
    [];
  const value = {
    asks,
    keep: vi.fn(),
    admit: vi.fn(
      (signal: AbortSignal, later: (code: string) => void) =>
        new Promise<Admission>((answer) => asks.push({ signal, later, answer })),
    ),
    async answer(value: Admission) {
      await act(async () => asks.at(-1)!.answer(value));
    },
    async open(opened = session()) {
      await value.answer({ kind: "open", session: opened as unknown as NamedDocumentSession });
      return opened;
    },
  };
  return value;
}

function Harness(props: {
  door: LiveNoteDoor | null;
  noteKey: string | null;
  dirty?: () => boolean;
}) {
  note = useLiveNote(props.door, props.noteKey, props.dirty ? { dirty: props.dirty } : {});
  return null;
}
async function render(value: LiveNoteDoor | null, key: string | null = "a", dirty?: () => boolean) {
  await act(async () =>
    root.render(<Harness door={value} noteKey={key} {...(dirty ? { dirty } : {})} />),
  );
}
function unloadWarns() {
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  return unload.defaultPrevented;
}

it("opens on mount, follows the session, and shows it once it is live", async () => {
  const d = door();
  await render(d);
  expect(note.phase).toBe("opening");
  const opened = await d.open();
  expect(note.phase).toBe("open");
  expect(note.session).toBe(opened);
  expect(opened.reconnect).toHaveBeenCalledOnce();
  expect(note.shown).toBe(false);
  await act(async () => opened.report({ status: "live", holds: true }));
  expect(note.shown).toBe(true);
  expect(note.state?.status).toBe("live");
});

it("opens again only when the key changes, closes the last session and keeps its unsent edits", async () => {
  const d = door();
  await render(d, "a");
  const first = await d.open();
  await act(async () => first.report({ status: "live", pendingUpdates: 1, unsent: true }));
  // A new door object for the same note asks nothing.
  await render({ ...d }, "a");
  expect(d.admit).toHaveBeenCalledOnce();
  await render(d, "b");
  expect(first.close).toHaveBeenCalledOnce();
  expect(d.keep).toHaveBeenCalledExactlyOnceWith(first.doc, false);
  expect(d.admit).toHaveBeenCalledTimes(2);
  expect(note.session).toBeNull();
  expect(note.shown).toBe(false);
});

it("closes an answer that arrives after a newer ask, unseen", async () => {
  const d = door();
  await render(d, "a");
  const early = d.asks[0]!;
  await render(d, "b");
  expect(early.signal.aborted).toBe(true);
  const late = session();
  await act(async () =>
    early.answer({ kind: "open", session: late as unknown as NamedDocumentSession }),
  );
  expect(late.close).toHaveBeenCalledOnce();
  expect(late.reconnect).not.toHaveBeenCalled();
  expect(note.session).toBeNull();
  expect(note.phase).toBe("opening");
});

it("asks again after a doubling wait while the note is being prepared", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const d = door();
  await render(d);
  await d.answer({ kind: "preparing" });
  await act(async () => vi.advanceTimersByTime(999));
  expect(d.admit).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTime(1));
  expect(d.admit).toHaveBeenCalledTimes(2);
  await d.answer({ kind: "preparing" });
  await act(async () => vi.advanceTimersByTime(1_999));
  expect(d.admit).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTime(1));
  expect(d.admit).toHaveBeenCalledTimes(3);
  await d.open();
  expect(note.phase).toBe("open");
});

it("waits until the door is ready, says so after 15 seconds, and asks again once it is", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const d = door();
  const answers: ((ready: boolean) => void)[] = [];
  const ready = vi.fn(() => new Promise<boolean>((resolve) => answers.push(resolve)));
  await render(d);
  await d.answer({ kind: "waiting", ready });
  expect(note.phase).toBe("waiting");
  expect(note.waitedLong).toBe(false);
  // Not ready yet: ask again after the wait.
  await act(async () => answers[0]!(false));
  await act(async () => vi.advanceTimersByTime(1_000));
  expect(ready).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTime(14_000));
  expect(note.waitedLong).toBe(true);
  await act(async () => answers[1]!(true));
  expect(d.admit).toHaveBeenCalledTimes(2);
  await d.open();
  expect(note.phase).toBe("open");
});

it("reports a refusal with its code, a later one even while open, and none from an old ask", async () => {
  const d = door();
  await render(d);
  await d.answer({ kind: "refused", code: "live_host_full" });
  expect(note).toMatchObject({ phase: "refused", code: "live_host_full", refusals: 1 });
  await act(async () => note.open());
  const opened = await d.open();
  expect(note).toMatchObject({ phase: "open", code: null });
  await act(async () => d.asks[1]!.later("live_paused_by_owner"));
  expect(note).toMatchObject({ phase: "refused", code: "live_paused_by_owner", refusals: 2 });
  // The session going live again ends the refusal.
  await act(async () => opened.report({ status: "live" }));
  expect(note.phase).toBe("open");
  await act(async () => note.open());
  await act(async () => d.asks[1]!.later("live_host_full"));
  expect(note).toMatchObject({ phase: "opening", refusals: 2 });
});

it("reads a door that throws as refused with no code", async () => {
  const d = door();
  d.admit.mockRejectedValueOnce(new Error("Failed to fetch"));
  await render(d);
  expect(note).toMatchObject({ phase: "refused", code: null });
});

it("holds a closed session to review once access ends, and asks again only when told to", async () => {
  const d = door();
  await render(d);
  const opened = await d.open();
  await act(async () => opened.report({ status: "live", pendingUpdates: 1, unsent: true }));
  await render(null);
  expect(opened.close).toHaveBeenCalledOnce();
  expect(note.session).toBe(opened);
  expect(note.state).toMatchObject({ status: "closed", unsent: true });
  expect(unloadWarns()).toBe(true);
  // Access returns: nothing reopens by itself.
  await render(d);
  expect(d.admit).toHaveBeenCalledOnce();
  expect(note.session).toBe(opened);
  // A door with no session to give: an ask in flight stops and the page goes idle.
  await act(async () => note.open());
  expect(d.admit).toHaveBeenCalledTimes(2);
  await render(null);
  expect(d.asks[1]!.signal.aborted).toBe(true);
  expect(note.phase).toBe("idle");
});

it("drops the note when the key goes", async () => {
  const d = door();
  await render(d);
  const opened = await d.open();
  await render(d, null);
  expect(opened.close).toHaveBeenCalledOnce();
  expect(note).toMatchObject({ phase: "idle", session: null, state: null });
  expect(unloadWarns()).toBe(false);
});

it("asks before leaving while edits are unsent or the page is dirty, and keeps nothing it was told to discard", async () => {
  let dirty = false;
  const d = door();
  await render(d, "a", () => dirty);
  const opened = await d.open();
  const action = vi.fn();
  await act(async () => note.leave(action));
  expect(action).toHaveBeenCalledOnce();
  dirty = true;
  expect(unloadWarns()).toBe(true);
  await act(async () => note.leave(action));
  expect(note.leaving).not.toBeNull();
  await act(async () => note.leaving!.cancel());
  expect(action).toHaveBeenCalledOnce();
  dirty = false;
  await act(async () => opened.report({ status: "quarantined", unsent: true }));
  expect(unloadWarns()).toBe(true);
  await act(async () => note.leave(() => note.open()));
  await act(async () => note.leaving!.confirm());
  expect(opened.close).toHaveBeenCalledOnce();
  expect(d.keep).not.toHaveBeenCalled();
  expect(d.admit).toHaveBeenCalledTimes(2);
});

it("keeps discarded edits as discarded and opens the note again", async () => {
  const d = door();
  await render(d);
  const opened = await d.open();
  await act(async () => opened.report({ status: "disconnected", pendingUpdates: 1, unsent: true }));
  await act(async () => note.discard());
  expect(d.keep).toHaveBeenCalledExactlyOnceWith(opened.doc, true);
  expect(opened.close).toHaveBeenCalledOnce();
  expect(d.admit).toHaveBeenCalledTimes(2);
});

it("closes on unmount and keeps the unsent edits", async () => {
  const d = door();
  await render(d);
  const opened: Session = await d.open();
  await act(async () => opened.report({ status: "live", pendingUpdates: 1, unsent: true }));
  await act(async () => root.unmount());
  root = createRoot(container);
  expect(opened.close).toHaveBeenCalledOnce();
  expect(d.keep).toHaveBeenCalledExactlyOnceWith(opened.doc, false);
  expect(unloadWarns()).toBe(false);
});
