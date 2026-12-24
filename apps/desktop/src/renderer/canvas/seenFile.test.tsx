// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ENGINE_SOURCED_ORIGIN } from "../collab/engineYDocProvider";
import { SeenWidgetProvider } from "./ChangeGlow";
import { SeenCanvas } from "./seen";
import { SeenGone, useSeenDoc, useSeenFile } from "./seenFile";

let token: string | null = "1";
vi.mock("../bridge", () => ({
  bridge: () => ({ fileTokens: async () => ({ tokens: [token] }) }),
}));

let seen: SeenCanvas;
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  token = "1";
  seen = new SeenCanvas("home", "canvas");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const lit = () => seen.beat("a") > 0;

function File({ revision, doc }: { revision: number; doc: Y.Doc | null }) {
  useSeenFile("w", "a.md", revision);
  useSeenDoc(doc);
  return <button>Type</button>;
}
/** The file changes on disk to `next`, or may have. */
let revision = 0;
async function open(doc: Y.Doc | null = null) {
  const page = () => (
    <>
      <article data-cv-id="a">
        <SeenWidgetProvider seen={seen} id="a">
          <File revision={revision} doc={doc} />
        </SeenWidgetProvider>
      </article>
      <article data-cv-id="b">
        <button>Other</button>
      </article>
    </>
  );
  const view = render(page());
  await pass();
  const changed = async (next: string | null) => {
    token = next;
    revision += 1;
    view.rerender(page());
    await pass();
  };
  return { view, changed };
}

it("lights a file that changed, not one that was only touched or read for the first time", async () => {
  const { changed } = await open();
  await changed("1");
  expect(lit()).toBe(false);
  await changed("2");
  expect(lit()).toBe(true);
});

it("keeps what it knew when a file can't be read, and compares once it can", async () => {
  const { changed } = await open();
  await changed(null);
  expect(lit()).toBe(false);
  token = "2";
  await pass(2_000);
  expect(lit()).toBe(true);
});

it("lights a file that changed while its canvas was closed, or that is gone", async () => {
  (await open()).view.unmount();
  token = "2";
  const { view } = await open();
  expect(lit()).toBe(true);
  seen.seen("a");
  view.unmount();
  render(
    <SeenWidgetProvider seen={seen} id="a">
      <SeenGone />
    </SeenWidgetProvider>,
  );
  expect(lit()).toBe(true);
});

const type = (doc: Y.Doc, text: string, origin?: unknown) =>
  act(async () => doc.transact(() => doc.getMap("frontmatter").set("title", text), origin));

it("stays still for an edit made in the widget, and after its file is saved", async () => {
  const doc = new Y.Doc();
  const { view, changed } = await open(doc);
  act(() => view.getByText("Type").focus());
  await type(doc, "mine");
  await changed("2");
  await pass(5_000);
  expect(lit()).toBe(false);
});

it("lights at once for an edit from outside or from another widget, and once for its save", async () => {
  const doc = new Y.Doc();
  const { view, changed } = await open(doc);
  act(() => view.getByText("Type").focus());
  await type(doc, "mine");
  await type(doc, "theirs", ENGINE_SOURCED_ORIGIN);
  expect(lit()).toBe(true);
  seen.seen("a");
  await changed("2");
  await pass(5_000);
  expect(lit()).toBe(false);
  act(() => view.getByText("Other").focus());
  await type(doc, "beside");
  expect(lit()).toBe(true);
});

it("lights as a run of outside edits starts and once more when it is over", async () => {
  const doc = new Y.Doc();
  await open(doc);
  let lights = 0;
  for (let i = 0; i < 5; i += 1) {
    await type(doc, `${i}`, ENGINE_SOURCED_ORIGIN);
    if (lit()) lights += 1;
    seen.seen("a");
    await pass(1_000);
  }
  expect(lights).toBe(1);
  await pass(1_000);
  expect(lit()).toBe(true);
});

it("ignores what the engine notes about a file", async () => {
  const doc = new Y.Doc();
  await open(doc);
  await act(async () =>
    doc.transact(() => doc.getMap("meta").set("dohcMarkdownSource", "x"), ENGINE_SOURCED_ORIGIN),
  );
  expect(lit()).toBe(false);
});

it("lights when a live editor never says what changed its file", async () => {
  const { changed } = await open(new Y.Doc());
  await changed("2");
  expect(lit()).toBe(false);
  await pass(2_000);
  expect(lit()).toBe(true);
});
