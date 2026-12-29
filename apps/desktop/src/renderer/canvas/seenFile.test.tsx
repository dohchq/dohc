// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useRef } from "react";
import * as Y from "yjs";
import { ENGINE_SOURCED_ORIGIN } from "../collab/engineYDocProvider";
import { SeenWidgetProvider } from "./ChangeGlow";
import { SeenCanvas } from "./seen";
import {
  compareClosedPages,
  SeenFolder,
  SeenGone,
  leaveSeenNotes,
  seenRecord,
  useSeenDoc,
  useSeenFile,
  useSeenPictures,
} from "./seenFile";

let token: string | null = "1";
// Files with tokens of their own.
let own: Record<string, string | null> = {};
// What a file holds once the edits still on their way to it are saved.
let unsaved: string | undefined;
let save: () => Promise<void> = async () => {};
let reading: Promise<void> | undefined;
vi.mock("../bridge", () => ({
  bridge: () => ({
    retryEngineYDocSave: async () => {
      await save();
      token = unsaved ?? token;
      return "settled";
    },
    fileTokens: async ({ paths }: { paths: string[] }) => {
      const tokens = paths.map((path) => (path in own ? own[path] : token));
      await reading;
      return { tokens };
    },
  }),
}));

let seen: SeenCanvas;
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  token = "1";
  own = {};
  unsaved = undefined;
  save = async () => {};
  reading = undefined;
  seen = new SeenCanvas("home", "canvas");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const lit = () => seen.beat("a") > 0;

function File({
  revision,
  doc,
  savingSketch,
}: {
  revision: number;
  doc: Y.Doc | null;
  savingSketch: boolean;
}) {
  useSeenFile("w", "a.md", revision);
  useSeenDoc(doc, "w", "a.md", savingSketch);
  return <button>Type</button>;
}
/** The file changes on disk to `next`, or may have. */
let revision = 0;
async function open(doc: Y.Doc | null = null, savingSketch = false) {
  const page = () => (
    <>
      <article data-cv-id="a">
        <SeenWidgetProvider seen={seen} id="a">
          <File revision={revision} doc={doc} savingSketch={savingSketch} />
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
  await pass(2_000);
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
  // It failed for now, but it is the same picture.
  await second.done("error");
  expect(lit()).toBe(false);
  token = "gone";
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

it.each([false, true])(
  "reopens before the final sketch token read, with another visit: %s",
  async (visit) => {
    const doc = new Y.Doc();
    const { view } = await open(doc, true);
    act(() => view.getByText("Type").focus());
    await type(doc, "mine");
    await pass(3_000);
    view.unmount();
    if (visit) {
      const middle = await open(doc, true);
      await pass(3_000);
      middle.view.unmount();
    }
    await pass(visit ? 4_000 : 7_000);
    token = "2";
    await pass(1_000);
    await open(doc);
    await pass(2_000);
    expect(lit()).toBe(false);
    await type(doc, "theirs", ENGINE_SOURCED_ORIGIN);
    expect(lit()).toBe(true);
  },
);

it.each(["version", "close", "second view"])(
  "recognizes a sketch's own delayed save on %s",
  async (how) => {
    const doc = new Y.Doc();
    const { view } = await open(doc, true);
    act(() => view.getByText("Type").focus());
    await type(doc, "mine");
    await pass(3_000);
    unsaved = "2";
    if (how === "version") {
      await leaveSeenNotes("w");
      expect(token).toBe("2");
    }
    view.unmount();
    if (how === "second view") await pass(7_000);
    token = "2";
    if (how !== "second view") doc.destroy();
    await pass(12_000);
    const back = await open();
    expect(lit()).toBe(false);
    await back.changed("3");
    expect(lit()).toBe(true);
  },
);

it.each([true, false])(
  "keeps a note's last save when the version changes, never the other version's file, closed first: %s",
  async (closed) => {
    const doc = new Y.Doc();
    const { view } = await open(doc);
    act(() => view.getByText("Type").focus());
    await type(doc, "mine");
    if (closed) token = "2";
    else unsaved = "2";
    if (closed) view.unmount();
    await leaveSeenNotes("other");
    await leaveSeenNotes("w");
    token = "another version";
    if (!closed) view.unmount();
    doc.destroy();
    await pass(5_000);
    token = "2";
    const back = await open();
    expect(lit()).toBe(false);
    await back.changed("3");
    expect(lit()).toBe(true);
  },
);

it.each([
  ["stays still when that save is slow", false],
  ["lights when that save is refused for someone else's file", true],
])("%s", async (_, refused) => {
  const doc = new Y.Doc();
  const { view } = await open(doc);
  act(() => view.getByText("Type").focus());
  await type(doc, "mine");
  view.unmount();
  unsaved = "2";
  save = async () => {
    if (!refused) return void (await new Promise((done) => setTimeout(done, 3_000)));
    token = "theirs";
    throw new Error("conflict-stale-target");
  };
  const left = leaveSeenNotes("w");
  await pass(5_000);
  await left;
  await open();
  expect(lit()).toBe(refused);
});

it("lights for someone else's file that a closing note was already reading", async () => {
  const doc = new Y.Doc();
  const { view } = await open(doc);
  act(() => view.getByText("Type").focus());
  await type(doc, "mine");
  view.unmount();
  token = "theirs";
  let read!: () => void;
  reading = new Promise((done) => (read = done));
  await pass(2_000);
  save = async () => {
    throw new Error("conflict-stale-target");
  };
  const left = leaveSeenNotes("w");
  read();
  await left;
  await pass();
  await open();
  expect(lit()).toBe(true);
});

it("lights for someone else's edit that comes while a closed note is still saving", async () => {
  const doc = new Y.Doc();
  const { view } = await open(doc);
  act(() => view.getByText("Type").focus());
  await type(doc, "mine");
  view.unmount();
  await type(doc, "theirs", ENGINE_SOURCED_ORIGIN);
  expect(lit()).toBe(true);
});

it("lights for a change from before a note opened, even when it is typed in at once", async () => {
  (await open()).view.unmount();
  token = "2";
  const doc = new Y.Doc();
  seen = new SeenCanvas("home", "canvas");
  const opening = open(doc);
  await type(doc, "mine");
  await opening;
  await pass(2_000);
  expect(lit()).toBe(true);
});

it("reopens a note that was just typed in without losing its own save", async () => {
  const doc = new Y.Doc();
  const first = await open(doc);
  act(() => first.view.getByText("Type").focus());
  await type(doc, "mine");
  first.view.unmount();
  const second = await open(doc);
  await second.changed("2");
  await pass(5_000);
  expect(lit()).toBe(false);
  await type(doc, "theirs", ENGINE_SOURCED_ORIGIN);
  expect(lit()).toBe(true);
});

it("lights once for a run of edits that one light covered", async () => {
  const doc = new Y.Doc();
  await open(doc);
  await type(doc, "a", ENGINE_SOURCED_ORIGIN);
  await pass(100);
  await type(doc, "b", ENGINE_SOURCED_ORIGIN);
  await pass(800);
  seen.seen("a");
  await pass(5_000);
  expect(lit()).toBe(false);
});

const folder = (...names: string[]) => (
  <SeenWidgetProvider seen={seen} id="a">
    <SeenFolder
      workspaceId="w"
      schemaPath="Trips/collection.yaml"
      files={names.map((path) => ({ path }))}
      revision={0}
    />
  </SeenWidgetProvider>
);

it("lights a received Collection for a record edited, added or deleted, and for its rules", async () => {
  const view = render(folder("Trips/a.md", "Trips/b.md", "Trips/old/c.md", "Other/d.md"));
  await pass();
  const draw = async (...names: string[]) => {
    view.rerender(folder(...names));
    await pass();
    const was = lit();
    seen.seen("a");
    return was;
  };
  own["Trips/old/c.md"] = own["Other/d.md"] = "2";
  expect(await draw("Trips/a.md", "Trips/b.md", "Trips/old/c.md", "Other/d.md")).toBe(false);
  own["Trips/a.md"] = "2";
  expect(await draw("Trips/a.md", "Trips/b.md")).toBe(true);
  expect(await draw("Trips/a.md", "Trips/b.md")).toBe(false);
  expect(await draw("Trips/a.md")).toBe(true);
  expect(await draw("Trips/a.md", "Trips/new.md")).toBe(true);
  own["Trips/collection.yaml"] = "2";
  expect(await draw("Trips/a.md", "Trips/new.md")).toBe(true);
});

it("compares a received Collection only when every record can be read, also past one request", async () => {
  const many = Array.from({ length: 600 }, (_, i) => `Trips/${i}.md`);
  const view = render(folder(...many));
  await pass();
  own["Trips/599.md"] = null;
  view.rerender(folder(...many));
  await pass();
  expect(lit()).toBe(false);
  own["Trips/599.md"] = "2";
  await pass(2_000);
  expect(lit()).toBe(true);
});

it("stays still for a record edited here, and lights when someone else's edit comes with it", async () => {
  const names = ["Trips/a.md", "Trips/b.md"];
  const view = render(folder(...names));
  await pass();
  const edit = async (outside: boolean) => {
    const written = seen.writing("a");
    own["Trips/a.md"] = `mine ${outside}`;
    if (outside) own["Trips/b.md"] = "theirs";
    // The files say so before the write ends, and more than once.
    view.rerender(folder(...names));
    await pass();
    view.rerender(folder(...names));
    await pass();
    expect(lit()).toBe(false);
    seen.mine("a", [seenRecord("Trips/a.md")]);
    written([]);
    return lit();
  };
  expect(await edit(false)).toBe(false);
  expect(await edit(true)).toBe(true);
});

it("compares the other records when one can't be read, and any spelling of .md", async () => {
  own["Trips/b.md"] = null;
  const files = ["Trips/A.MD", "Trips/b.md"];
  const view = render(folder(...files));
  await pass(2_000);
  own["Trips/A.MD"] = "2";
  view.rerender(folder(...files));
  await pass(2_000);
  expect(lit()).toBe(true);
  seen.seen("a");
  view.rerender(folder(...files));
  await pass(2_000);
  expect(lit()).toBe(false);
});

it("lights an app or list whose source is gone, once, and again when it is back", async () => {
  const gone = async (ms = 2_000) => {
    const view = render(
      <SeenWidgetProvider seen={seen} id="a">
        <SeenGone />
      </SeenWidgetProvider>,
    );
    await pass(ms);
    view.unmount();
  };
  await gone();
  expect(lit()).toBe(false);
  seen = new SeenCanvas("home", "other");
  seen.app("a", { kind: "files", digest: "1" });
  // Missing only for a moment, such as while it loads.
  await gone(1_000);
  await pass(5_000);
  expect(lit()).toBe(false);
  await gone();
  expect(lit()).toBe(true);
  seen.seen("a");
  await gone();
  expect(lit()).toBe(false);
  seen.app("a", { kind: "files", digest: "1" });
  expect(lit()).toBe(true);
});

it("lights a file changed elsewhere though the person types before its editor says so", async () => {
  const doc = new Y.Doc();
  const { view, changed } = await open(doc);
  await changed("2");
  act(() => view.getByText("Type").focus());
  await type(doc, "mine");
  await pass(2_000);
  expect(lit()).toBe(true);
});

it("finds a page changed while closed without resolving other canvases or marking the page read", async () => {
  const page = {
    id: "a",
    reference: "ref",
    source: { kind: "file" as const, path: "Plans/Night train.md" },
  };
  seen.rememberPages([page]);
  seen.file("a", "1");
  await act(async () => {});
  expect(JSON.stringify(localStorage)).not.toContain("Night train");
  const files = [{ path: page.source.path, kind: "file" as const }];
  const cold = new SeenCanvas("home", "canvas");
  const compare = (reference: string) =>
    compareClosedPages(
      "home",
      files,
      [{ seen: cold, cards: [{ id: "a", reference }] }],
      new AbortController().signal,
    );
  await compare("ref");
  expect(cold.changed()).toBe(false);
  token = "2";
  await compare("other");
  expect(cold.changed()).toBe(false);
  await compare("ref");
  expect(cold.changed()).toBe(true);
  expect(cold.beat("a")).toBe(0);
  // A speculative hint must be checked against disk again after reopening.
  await act(async () => {});
  expect(new SeenCanvas("home", "canvas").changed()).toBe(false);
  cold.keep(new Set(["a"]));
  cold.file("a", "2", true);
  expect(cold.beat("a")).toBeGreaterThan(0);
  cold.seen("a");
  expect(cold.changed()).toBe(false);
});

it("drops a late page check once someone visits the canvas", async () => {
  const page = { id: "a", reference: "ref", source: { kind: "file" as const, path: "page.md" } };
  seen.rememberPages([page]);
  seen.file("a", "1");
  await act(async () => {});
  let release!: () => void;
  reading = new Promise<void>((resolve) => {
    release = resolve;
  });
  token = "2";
  const checked = compareClosedPages(
    "home",
    [{ path: "page.md", kind: "file" }],
    [{ seen, cards: [page] }],
    new AbortController().signal,
  );
  seen.keep(new Set(["a"]));
  release();
  await checked;
  expect(seen.changed()).toBe(false);
});
