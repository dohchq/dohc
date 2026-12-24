// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useRef } from "react";
import * as Y from "yjs";
import { ENGINE_SOURCED_ORIGIN } from "../collab/engineYDocProvider";
import { SeenWidgetProvider } from "./ChangeGlow";
import { SeenCanvas } from "./seen";
import { SeenGone, useSeenDoc, useSeenFile, useSeenPictures } from "./seenFile";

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

const linked = (looks: Record<string, string>, own = false) =>
  seen.links("a", new Map(Object.entries(looks).map(([to, look]) => [to, { looks: look, own }])));

it("lights a note whose link looks different, not one that gained or lost a link", () => {
  linked({ plan: "Plan", team: "Team" });
  linked({ plan: "Plan" });
  linked({ plan: "Plan", team: "Our team" });
  expect(lit()).toBe(false);
  linked({ plan: "plan (missing)", team: "Our team" });
  expect(lit()).toBe(true);
  linked({ team: "Our team" });
  expect(lit()).toBe(false);
});

it("stays still when a missing link is opened here, which makes its note", () => {
  linked({ plan: "plan (missing)" });
  seen.mine("a", ["notes/plan.md"]);
  const link = (looks: string) => new Map([["plan", { looks, file: "notes/plan.md", own: false }]]);
  seen.links("a", link("plan"));
  expect(lit()).toBe(false);
  seen.links("a", link("Other"));
  expect(lit()).toBe(true);
});

it("lights a note whose link changed while it was closed, and not for its own name", async () => {
  linked({ plan: "Plan" });
  await pass();
  seen = new SeenCanvas("home", "canvas");
  linked({ plan: "Plan" }, true);
  linked({ plan: "New plan" }, true);
  expect(lit()).toBe(false);
  await pass();
  seen = new SeenCanvas("home", "canvas");
  linked({ plan: "Old plan" });
  expect(lit()).toBe(true);
});

function Note({ src }: { src: string }) {
  const note = useRef<HTMLDivElement>(null);
  useSeenPictures("w", note);
  return (
    <div ref={note}>
      <img alt="chart" src={src} />
    </div>
  );
}
function draw(src = "dohc-file://w/pics/a%20b.png") {
  const view = render(
    <SeenWidgetProvider seen={seen} id="a">
      <Note src={src} />
    </SeenWidgetProvider>,
  );
  const picture = view.getByAltText("chart");
  const done = async (event: "load" | "error") => {
    fireEvent(picture, new Event(event));
    await pass();
  };
  return { view, done };
}

it("lights a note whose picture is another one, or can't be shown, once it is drawn again", async () => {
  const first = draw();
  await first.done("load");
  await first.done("load");
  expect(lit()).toBe(false);
  first.view.unmount();
  token = "2";
  const second = draw();
  expect(lit()).toBe(false);
  await second.done("load");
  expect(lit()).toBe(true);
  seen.seen("a");
  await second.done("error");
  expect(lit()).toBe(true);
});

it("keeps what it knew when a picture's file can't be read, and leaves out pictures from the web", async () => {
  const { done, view } = draw();
  await done("load");
  token = null;
  await done("load");
  token = "gone";
  await done("load");
  view.unmount();
  const web = draw("https://example.com/a.png");
  await web.done("load");
  await web.done("error");
  expect(lit()).toBe(false);
});
