import { afterEach, vi } from "vitest";

// jsdom implements no hit testing: document.elementFromPoint does not exist.
// ProseMirror calls it on every pointer press (posAtCoords, reached from its
// mousedown handler) without a feature guard, so a renderer test that clicks
// or types into the WYSIWYG editor throws an uncaught TypeError inside the
// listener, and vitest fails a run that produced unhandled errors.
//
// null is the true value: jsdom lays nothing out, every rect is 0x0, and no
// element is at any point. ProseMirror handles null (`if (!elt || ...)`) and
// falls back to its own rect maths. It feature-guards caretPositionFromPoint
// and caretRangeFromPoint, so those two need no stub.
//
// The stub matters under load. elementFromPoint takes 0 calls in a serial run
// and 3 across 16 concurrent runs, and unregistering this file puts
// "elementFromPoint is not a function" back into 21 of 32 loaded runs.
//
// Registered as a vitest setupFile, so it runs inside each test file's own
// environment. The typeof guard keeps it inert in the node-environment suites,
// which have no document at all.
if (typeof document !== "undefined" && typeof document.elementFromPoint !== "function") {
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    writable: true,
    value: () => null,
  });
}

// jsdom has window.scrollTo but no Element.prototype.scrollTo. The editor tab
// strip calls it to reveal the active tab, which a test that gives elements a
// width reaches. With nothing laid out there is nothing to scroll, so it does
// nothing. A test that checks scrolling installs its own.
if (typeof Element !== "undefined" && typeof Element.prototype.scrollTo !== "function") {
  Object.defineProperty(Element.prototype, "scrollTo", {
    configurable: true,
    writable: true,
    value: () => undefined,
  });
}

// jsdom runs no animations and has no document.getAnimations. A theme change
// reads it to end the color transitions it starts (theme.ts); with nothing
// animated, no animation is the honest answer.
if (typeof document !== "undefined" && typeof document.getAnimations !== "function") {
  Object.defineProperty(document, "getAnimations", {
    configurable: true,
    writable: true,
    value: () => [],
  });
}

if (typeof document !== "undefined") {
  const { configure } = await import("@testing-library/dom");
  configure({ asyncUtilTimeout: 10_000 });
}

// vi.waitFor has the same fixed 1 s default and no setting for it, so every
// desktop suite gets the same 10 s here. An explicit timeout still wins.
// Under fake timers each check advances the fake clock by the interval, so a
// longer wait would move fake time further; those waits keep vitest's default.
const waitFor = vi.waitFor;
vi.waitFor = (callback, options) =>
  waitFor(
    callback,
    typeof options === "number" || vi.isFakeTimers() ? options : { timeout: 10_000, ...options },
  );

// jsdom has no Worker. Every opening note asks the note-check worker
// (src/renderer/editor/lossyNote.ts) whether it is a lossy note, so renderer
// tests answer that one worker in-thread with the same check. Any other
// worker still fails to construct, as it does without this.
if (typeof window !== "undefined" && typeof globalThis.Worker === "undefined") {
  const { isLossyDocumentState, markdownVerdict } =
    await import("@dohc/ydoc-projection/lossy-markdown");
  class NoteCheckWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    #closed = false;
    constructor(url: URL | string) {
      if (!String(url).includes("lossyNote.worker")) {
        throw new ReferenceError("Worker is not defined");
      }
    }
    postMessage(data: {
      id: number;
      markdown?: string;
      state?: Uint8Array;
      headSha256?: string | null;
    }): void {
      void Promise.resolve().then(() => {
        const answer = {
          verdict: data.state
            ? isLossyDocumentState(data.state, data.headSha256 ?? null)
              ? "lossy"
              : "clear"
            : markdownVerdict(data.markdown ?? ""),
        };
        if (!this.#closed) this.onmessage?.({ data: { id: data.id, ...answer } });
      });
    }
    terminate(): void {
      this.#closed = true;
    }
  }
  Object.defineProperty(globalThis, "Worker", {
    configurable: true,
    writable: true,
    value: NoteCheckWorker,
  });
}
// What this window told about each workspace's conditions outlives a mount,
// as it does across workspace switches, so every test starts with none told.
const { forgetConditionsForTests } = await import("./src/notices/conditions");
afterEach(() => forgetConditionsForTests());

// Tests reuse made-up content hashes for different text, and some stub the
// worker, so no verdict or check outlives its test. A shared test worker keeps
// the stub above across files, so every file resets after each test.
if (typeof window !== "undefined") {
  const { resetLossyNoteCheckForTests } = await import("./src/renderer/editor/lossyNote");
  afterEach(() => resetLossyNoteCheckForTests());
  const { resetPendingSendsForTests } = await import("./src/renderer/workbench/pendingSends");
  afterEach(() => resetPendingSendsForTests());
}
