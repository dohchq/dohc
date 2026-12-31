// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { SeenWidgetProvider } from "./ChangeGlow";
import { SeenCanvas } from "./seen";
import { NO_REFRESH_CAUSES } from "../refreshCauses";
import { CanvasFile, FileWidget } from "./CanvasFile";
import { CanvasReadable, useOpenNear } from "./openNear";
import { WidgetFrame } from "./WidgetSettings";
import { canvasContext } from "./canvasContext.testSupport";
import type { LargeFileSync } from "../../ipc/bridgeContract";
import { canSwitchToWorkspace, saveDraftsBeforeVersionChange } from "../pendingEditorDrafts";
import { OfficeHost } from "./OfficeEditor";

it("keeps the Office draft through unrelated refreshes and only writes an explicitly requested export", async () => {
  const ctx = context();
  const saveOfficeCopy = vi.fn(async () => ({ path: "Plan (edited).pptx" }));
  vi.stubGlobal("dohcDesktop", {
    readOfficeFile: async () => ({ bytes: Uint8Array.of(1), versionId: "main" }),
    saveOfficeCopy,
  });
  const postMessage = vi.fn();
  const port = { postMessage, close: vi.fn(), onmessage: (_: unknown) => {} };
  vi.stubGlobal(
    "MessageChannel",
    class {
      port1 = port;
      port2 = {};
    },
  );
  const widget = (mountContentEpoch: number, removed = false) => (
    <WorkspaceSessionProvider workspaceId={ctx.workspaceId}>
      <OfficeHost workspaceId={ctx.workspaceId}>
        {!removed && (
          <FileWidget
            key={mountContentEpoch}
            ctx={{ ...ctx, mountContentEpoch, versionEpoch: mountContentEpoch }}
            path="Plan.pptx"
            revision={1}
            inUse
            showing
          />
        )}
      </OfficeHost>
    </WorkspaceSessionProvider>
  );
  const view = render(widget(0));
  fireEvent.click(screen.getByText("Edit a copy"));
  const frame = await screen.findByTitle("Edit Plan.pptx");
  fireEvent.load(frame);
  const reply = (data: unknown) => act(() => port.onmessage({ data }));
  reply({ kind: "ready" });
  view.rerender(widget(1));
  expect(screen.getByTitle("Edit Plan.pptx")).toBe(frame);
  view.rerender(widget(2, true));
  expect(screen.getByTitle("Edit Plan.pptx")).toBe(frame);
  expect(await saveDraftsBeforeVersionChange(ctx.workspaceId)).toContain("Plan.pptx");
  act(() => {
    expect(canSwitchToWorkspace("another")).toBe(false);
  });
  expect(screen.getByRole("alert").textContent).toContain("another home");
  fireEvent.click(screen.getByText("Close"));
  fireEvent.click(screen.getByText("Keep editing"));
  const bytes = Uint8Array.of(2);
  reply({ kind: "export", bytes, id: 1 });
  expect(saveOfficeCopy).not.toHaveBeenCalled();
  vi.useFakeTimers();
  fireEvent.click(screen.getByText("Save a copy"));
  act(() => vi.advanceTimersByTime(30000));
  vi.useRealTimers();
  fireEvent.click(screen.getByText("Save a copy"));
  reply({ kind: "export", bytes, id: postMessage.mock.calls[0]![0].id });
  expect(saveOfficeCopy).not.toHaveBeenCalled();
  reply({ kind: "export", bytes, id: postMessage.mock.calls[1]![0].id, warning: "formatting" });
  expect(saveOfficeCopy).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Keep editing"));
  fireEvent.click(screen.getByText("Save a copy"));
  reply({ kind: "export", bytes, id: postMessage.mock.calls[2]![0].id, warning: "formula" });
  expect(screen.getByRole("alert").textContent).toContain("formula");
  fireEvent.click(screen.getByText("Save anyway"));
  expect(await screen.findByText("Saved Plan (edited).pptx")).toBeTruthy();
  expect(saveOfficeCopy).toHaveBeenCalledExactlyOnceWith({
    workspaceId: ctx.workspaceId,
    relativePath: "Plan.pptx",
    versionId: "main",
    bytes,
  });
  expect(await saveDraftsBeforeVersionChange(ctx.workspaceId)).toBeNull();
  expect(canSwitchToWorkspace("another")).toBe(true);
});

vi.mock("../FileInspector", () => ({
  FileInspector: ({
    path,
    appLookup,
    inAppFolder,
    knownMarkdownFiles,
  }: {
    path: string;
    appLookup?: string;
    inAppFolder?: boolean;
    knownMarkdownFiles?: readonly { link?: string }[];
  }) => (
    <button
      data-app-lookup={appLookup ?? ""}
      data-in-app={String(Boolean(inAppFolder))}
      data-links={knownMarkdownFiles?.map((page) => page.link).join(" ")}
    >
      {path}
    </button>
  ),
}));
vi.mock("./DocumentPreview", () => ({
  DocumentPreview: ({ path }: { path: string }) => <article>{path}</article>,
}));

function context() {
  return canvasContext({ workspaceId: "private", folder: "Fair" });
}

function sharedPlayer(path: string, canvas = path) {
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const ctx = context();
  const seen = new SeenCanvas(ctx.workspaceId, canvas);
  const page = (share: number) => (
    <WorkspaceSessionProvider workspaceId={ctx.workspaceId}>
      <SeenWidgetProvider seen={seen} id="a">
        <CanvasFile
          ctx={ctx}
          path={path}
          refreshCauses={{ ...NO_REFRESH_CAUSES, share }}
          revision={share}
        />
      </SeenWidgetProvider>
    </WorkspaceSessionProvider>
  );
  const view = render(page(1));
  return {
    seen,
    refresh: async (revision: number) => act(async () => view.rerender(page(revision))),
  };
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["song.mp3", "film.mp4"])(
  "keeps the player for %s when a shared canvas refresh changes another file",
  async (path) => {
    let token = "first";
    const fileTokens = vi.fn(async () => ({ tokens: [token] }));
    vi.stubGlobal("dohcDesktop", { fileTokens });
    const { seen, refresh } = sharedPlayer(path);
    const player = await screen.findByLabelText(path);
    const src = player.getAttribute("src");
    await refresh(2);
    expect(screen.getByLabelText(path)).toBe(player);
    expect(player.getAttribute("src")).toBe(src);
    expect(fileTokens).toHaveBeenCalledTimes(2);
    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
    expect(seen.beat("a")).toBe(0);
    token = "second";
    await refresh(3);
    await waitFor(() => expect(screen.getByLabelText(path).getAttribute("src")).not.toBe(src));
    expect(seen.beat("a")).toBeGreaterThan(0);
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledOnce();
  },
);

it("retries a failed widget comparison once without replacing the player again", async () => {
  vi.useFakeTimers();
  const fileTokens = vi
    .fn()
    .mockResolvedValueOnce({ tokens: ["first"] })
    .mockRejectedValueOnce(Error("busy"))
    .mockResolvedValue({ tokens: ["second"] });
  vi.stubGlobal("dohcDesktop", { fileTokens });
  const { seen, refresh } = sharedPlayer("film.mp4", "retry");
  await act(() => vi.advanceTimersByTimeAsync(0));
  const before = screen.getByLabelText("film.mp4");
  await refresh(2);
  const fallback = screen.getByLabelText("film.mp4");
  expect(fallback).not.toBe(before);
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(fileTokens).toHaveBeenCalledTimes(3);
  expect(screen.getByLabelText("film.mp4")).toBe(fallback);
  expect(seen.beat("a")).toBeGreaterThan(0);

  // The retry saw a later save. Its refresh must still load the saved bytes.
  await refresh(3);
  const saved = screen.getByLabelText("film.mp4");
  expect(saved).not.toBe(fallback);
  await refresh(4);
  expect(screen.getByLabelText("film.mp4")).toBe(saved);
});

it("classifies standalone private HTML as known and app-folder HTML as inAppFolder", async () => {
  vi.stubGlobal("dohcDesktop", {
    listSites: vi.fn(async () => ({ sites: [{ root: "apps/shop", title: "Shop" }] })),
  });
  const ctx = context();
  const view = render(
    <WorkspaceSessionProvider workspaceId="private">
      <CanvasFile ctx={ctx} path="notes/chart.html" revision={1} />
    </WorkspaceSessionProvider>,
  );
  await waitFor(() =>
    expect(screen.getByRole("button").getAttribute("data-app-lookup")).toBe("known"),
  );
  expect(screen.getByRole("button").getAttribute("data-in-app")).toBe("false");

  view.rerender(
    <WorkspaceSessionProvider workspaceId="private">
      <CanvasFile ctx={ctx} path="apps/shop/index.html" revision={2} />
    </WorkspaceSessionProvider>,
  );
  await waitFor(() => expect(screen.getByRole("button").getAttribute("data-in-app")).toBe("true"));
  expect(screen.getByRole("button").getAttribute("data-app-lookup")).toBe("known");
});

it("compares a new listing once across notes and skips it for images", () => {
  const ctx = context();
  const notes = ["Plan.md", "Trip.md"].map((path) => ({ path, kind: "file" as const }));
  const read = vi.fn(() => "Photo.png");
  const extra = {
    get path() {
      return read();
    },
    kind: "file" as const,
  };
  const cards = (paths: string[], files: typeof notes) =>
    paths.map((path) => <CanvasFile key={path} ctx={{ ...ctx, files }} path={path} revision={0} />);
  const view = render(cards(["Map.png"], notes));
  view.rerender(cards(["Map.png"], [...notes, extra]));
  expect(read).not.toHaveBeenCalled();

  const paths = notes.map((note) => note.path);
  view.rerender(cards(paths, notes));
  view.rerender(cards(paths, [...notes, extra]));
  expect(read).toHaveBeenCalledOnce();
  view.rerender(cards(paths, [...notes.toReversed(), extra]));
  for (const card of screen.getAllByRole("button"))
    expect(card.getAttribute("data-links")).toBe("Trip Plan");
});

it("updates every open note's links when a note is added, renamed, moved or deleted", () => {
  const ctx = context();
  const cards = (paths: string[]) => {
    const files = paths.map((path) => ({ path, kind: "file" as const }));
    return ["Fair/Plan.md", "Fair/Trip.md", "Shop/Stock.md"].map((path) => (
      <CanvasFile key={path} ctx={{ ...ctx, files }} path={path} revision={0} />
    ));
  };
  const view = render(cards(["Fair/Plan.md"]));
  const links = (...paths: string[]) => {
    view.rerender(cards(["Fair/Plan.md", ...paths]));
    return screen.getAllByRole("button").map((card) => card.getAttribute("data-links"));
  };
  expect(links("Fair/Packing.md")).toEqual([
    "Plan Packing",
    "Plan Packing",
    "Fair/Plan.md Fair/Packing.md",
  ]);
  expect(links("Fair/Boxes.md")).toEqual([
    "Plan Boxes",
    "Plan Boxes",
    "Fair/Plan.md Fair/Boxes.md",
  ]);
  // Two notes share a name, so each card's short link means the one beside it.
  expect(links("Fair/Boxes.md", "Shop/Boxes.md")).toEqual([
    "Plan Boxes Shop/Boxes.md",
    "Plan Boxes Shop/Boxes.md",
    "Fair/Plan.md Fair/Boxes.md Boxes",
  ]);
  expect(links("Shop/Boxes.md")).toEqual([
    "Plan Shop/Boxes.md",
    "Plan Shop/Boxes.md",
    "Fair/Plan.md Boxes",
  ]);
  expect(links()).toEqual(["Plan", "Plan", "Fair/Plan.md"]);
});

it("says how far a file over 10 MB is until other computers have it", () => {
  vi.stubGlobal("dohcDesktop", { platform: "win32" });
  const note = "Syncing… 40%";
  const widget = (sync?: LargeFileSync) => (
    <WidgetFrame title="Plans" actions={[]}>
      <FileWidget ctx={context()} path="Plans.zip" revision={0} inUse showing sync={sync} />
    </WidgetFrame>
  );
  const view = render(widget({ state: "moving", percent: 40 }));
  expect(screen.getByText(note)).toBeTruthy();
  view.rerender(widget());
  expect(screen.queryByText(note)).toBeNull();
});

/** Stands in for the browser telling where cards are, and when the window is idle. */
function stubView() {
  const cards = new Map<Element, (near: boolean, size?: number) => void>();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      seen = new Set<Element>();
      constructor(private tell: (entries: object[]) => void) {}
      observe(card: Element) {
        this.seen.add(card);
        cards.set(card, (near, size = 100) =>
          this.tell([{ isIntersecting: near, rootBounds: { width: size, height: size } }]),
        );
      }
      unobserve(card: Element) {
        cards.delete(card);
      }
      disconnect() {
        for (const card of this.seen) cards.delete(card);
      }
    },
  );
  const sizes: ((size: number) => void)[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(tell: (entries: object[]) => void) {
        sizes.push((size) => tell([{ contentRect: { width: size, height: size } }]));
      }
      observe() {}
      disconnect() {}
    },
  );
  const turns: (() => void)[] = [];
  const ask = vi.fn((next: () => void, _: IdleRequestOptions) => turns.push(next));
  vi.stubGlobal("requestIdleCallback", ask);
  vi.stubGlobal("cancelIdleCallback", () => turns.splice(0));
  const idle = () => act(async () => turns.splice(0).forEach((next) => next()));
  return { cards, sizes, turns, ask, idle };
}

it("opens a file once its card is near, keeps it open, and notices changes before that", async () => {
  const { cards, sizes, turns, ask, idle } = stubView();
  let token = "first";
  const fileTokens = vi.fn(async (_: { paths: string[] }) => ({ tokens: [token] }));
  vi.stubGlobal("dohcDesktop", { fileTokens });
  const ctx = context();
  const seen = new SeenCanvas(ctx.workspaceId, "near");
  const notes = Array.from({ length: 41 }, (_, i) => `${i}.md`);
  const page = (revision: number, { used = "", showing = true, readable = true } = {}) => (
    <WorkspaceSessionProvider workspaceId={ctx.workspaceId}>
      <CanvasReadable value={readable}>
        {[...notes, "plan.pdf"].map((path) => (
          <SeenWidgetProvider key={path} seen={seen} id={path}>
            <section aria-label={path}>
              <FileWidget
                ctx={ctx}
                path={path}
                revision={revision}
                inUse={path === used}
                showing={showing}
              />
            </section>
          </SeenWidgetProvider>
        ))}
      </CanvasReadable>
    </WorkspaceSessionProvider>
  );
  const open = () => screen.queryAllByRole("button").map((note) => note.textContent);
  const reads = () => fileTokens.mock.calls.filter(([{ paths }]) => paths[0] === "40.md").length;

  const view = render(page(1));
  await act(async () => {});
  expect(open()).toEqual([]);

  // Changed elsewhere while out of view, so the canvas can point to it.
  token = "second";
  await act(async () => view.rerender(page(2)));
  expect(seen.beat("40.md")).toBeGreaterThan(0);

  // In use while out of view, then no longer. Opening asks for nothing again.
  expect(reads()).toBe(2);
  await act(async () => view.rerender(page(2, { used: "40.md" })));
  await act(async () => view.rerender(page(2)));
  expect(open()).toEqual(["40.md"]);
  expect(reads()).toBe(2);

  // While the canvas is hidden or covered by an expanded widget, or has no size yet, where a card
  // lies says nothing. One observer waits for the size.
  await act(async () => view.rerender(page(2, { showing: false })));
  expect(cards.size).toBe(0);
  await act(async () => view.rerender(page(2)));
  act(() => [...cards.values()].forEach((tell) => tell(true, 0)));
  expect(cards.size).toBe(0);
  expect(sizes).toHaveLength(1);
  act(() => sizes[0]!(0));
  expect(cards.size).toBe(0);
  act(() => sizes[0]!(100));
  expect(cards.size).toBe(41);
  expect(turns).toHaveLength(0);

  // Zoomed out too far to read, only what is no page opens.
  await act(async () => view.rerender(page(2, { readable: false })));
  expect(cards.size).toBe(1);
  act(() => [...cards.values()][0]!(true));
  await idle();
  expect(open()).toEqual(["40.md"]);
  expect(screen.getByRole("article").textContent).toBe("plan.pdf");

  // Zoomed in again on twenty: too many to open together, also when one leaves before its turn.
  await act(async () => view.rerender(page(2)));
  const near = [...cards.values()];
  expect(near).toHaveLength(40);
  act(() => near.forEach((tell, i) => tell(i < 20)));
  act(() => near[19]!(false));
  await idle();
  expect(open()).toEqual([...notes.slice(0, 16), "40.md"]);
  // A busy window doesn't hold them up for long.
  expect(ask).toHaveBeenLastCalledWith(expect.anything(), { timeout: 1_000 });
  await idle();
  expect(open()).toEqual([...notes.slice(0, 19), "40.md"]);
  act(() => near.forEach((tell) => tell(false)));
  await idle();
  expect(open()).toEqual([...notes.slice(0, 19), "40.md"]);

  // Back on the canvas, all in view open together.
  await act(async () => view.rerender(page(2, { showing: false })));
  await act(async () => view.rerender(page(2)));
  act(() => [...cards.values()].slice(0, 20).forEach((tell) => tell(true)));
  await idle();
  expect(open()).toEqual([...notes.slice(0, 39), "40.md"]);

  // Something dragged over a file that is not open.
  fireEvent.dragEnter(screen.getByLabelText("39.md").querySelector("[data-cv-waiting]")!);
  expect(open()).toEqual(notes);
});

it("opens the other files once when one keeps failing to open", () => {
  const { cards, turns } = stubView();
  const opened: string[] = [];
  const names = ["a", ...Array.from({ length: 20 }, (_, i) => `${i}`)];
  function Card({ name }: { name: string }) {
    const card = useRef<HTMLDivElement>(null);
    useOpenNear(card, true, true, () => {
      if (name === "a") throw new Error("Too many updates");
      opened.push(name);
    });
    return <div ref={card} />;
  }
  render(names.map((name) => <Card key={name} name={name} />));
  act(() => [...cards.values()].forEach((tell) => tell(true)));
  expect(() => turns.shift()!()).toThrow("Too many updates");
  turns.shift()!();
  expect(opened).toEqual(names.slice(1));
  expect(turns).toHaveLength(0);
});
