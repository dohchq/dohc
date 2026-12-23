// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasFile, FileWidget } from "./CanvasFile";
import { WidgetFrame } from "./WidgetSettings";
import type { CanvasContext } from "./types";

const inspector = vi.hoisted(() => ({ renders: 0 }));
vi.mock("../FileInspector", () => ({
  FileInspector: ({
    path,
    onOpenPath,
    refreshCauses,
    appLookup,
    inAppFolder,
    headingTarget,
    scrollTarget,
    onScrollConsumed,
    knownMarkdownFiles,
  }: {
    path: string;
    onOpenPath: (path: string, heading?: { anchor: string; nonce: number }) => void;
    headingTarget?: { anchor: string };
    scrollTarget?: { line: number; nonce: number };
    onScrollConsumed?: (nonce: number) => void;
    refreshCauses: { history: number };
    appLookup?: string;
    inAppFolder?: boolean;
    knownMarkdownFiles?: readonly { link?: string }[];
  }) => {
    inspector.renders++;
    return (
      <button
        data-app-lookup={appLookup ?? ""}
        data-in-app={String(Boolean(inAppFolder))}
        data-heading={headingTarget?.anchor ?? ""}
        data-line={scrollTarget?.line ?? ""}
        data-links={knownMarkdownFiles?.map((page) => page.link).join(" ")}
        onClick={() => onOpenPath("More.md", { anchor: "Plan", nonce: 7 })}
        onDoubleClick={() => scrollTarget && onScrollConsumed?.(scrollTarget.nonce)}
      >
        {path} {refreshCauses.history}
      </button>
    );
  },
}));
vi.mock("./DocumentPreview", () => ({
  DocumentPreview: ({ path }: { path: string }) => <article>{path}</article>,
}));

function context(): CanvasContext {
  return {
    workspaceId: "private",
    channel: {} as CanvasContext["channel"],
    folder: "Fair",
    title: "Fair",
    files: [],
    folders: [],
    settings: null,
    revision: 0,
    open: vi.fn(),
    report: vi.fn(),
    notice: vi.fn(),
    refresh: vi.fn(),
    openSettings: vi.fn(),
  };
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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

it("falls back to unknown appLookup when HTML site discovery fails", async () => {
  vi.stubGlobal("dohcDesktop", {
    listSites: vi.fn(async () => {
      throw new Error("listSites failed");
    }),
  });
  render(
    <WorkspaceSessionProvider workspaceId="private">
      <CanvasFile ctx={context()} path="notes/chart.html" revision={1} />
    </WorkspaceSessionProvider>,
  );
  await waitFor(() =>
    expect(screen.getByRole("button").getAttribute("data-app-lookup")).toBe("unknown"),
  );
});

it.each([
  ["darwin", "Show in Finder"],
  ["win32", "Show in File Explorer"],
  ["linux", "Show in file manager"],
])(
  "%s reveals the current file from the widget menu and skips shared mounts",
  (platform, label) => {
    const revealExplorerPath = vi.fn(async () => {});
    vi.stubGlobal("dohcDesktop", { platform, revealExplorerPath });
    const ctx = context();
    const widget = (path: string) => (
      <WidgetFrame title="Flyer" actions={[]}>
        <FileWidget ctx={ctx} path={path} revision={0} />
      </WidgetFrame>
    );
    const view = render(widget("Shop/Flyer.pdf"));
    view.rerender(widget("Fair/Flyer.pdf"));
    fireEvent.click(screen.getByRole("button", { name: "Widget settings" }));
    fireEvent.click(screen.getByRole("menuitem", { name: label, hidden: true }));
    expect(revealExplorerPath).toHaveBeenCalledWith({
      workspaceId: "private",
      path: "Fair/Flyer.pdf",
    });
    view.rerender(widget("shared-with-me/Shop/Flyer.pdf"));
    expect(screen.queryByRole("button", { name: "Widget settings" })).toBeNull();
  },
);

it("locates the original opaque file through the admitted workspace operation", () => {
  const revealExplorerPath = vi.fn(async () => {});
  vi.stubGlobal("dohcDesktop", { revealExplorerPath });
  const path = "Files.v2/Maps/site.abc";
  render(<CanvasFile ctx={context()} path={path} revision={0} />);
  expect(screen.getByText("site.abc")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show in folder" }));
  expect(revealExplorerPath).toHaveBeenCalledWith({ workspaceId: "private", path });
});

it("lands a Page on the section a link names, and passes its own section links on", () => {
  const ctx = context();
  render(
    <WorkspaceSessionProvider workspaceId="private">
      <CanvasFile
        ctx={ctx}
        path="Notes.md"
        revision={0}
        headingTarget={{ anchor: "Steps", nonce: 3 }}
      />
    </WorkspaceSessionProvider>,
  );
  const page = screen.getByRole("button");
  expect(page.getAttribute("data-heading")).toBe("Steps");
  fireEvent.click(page);
  expect(ctx.open).toHaveBeenCalledWith(
    { kind: "file", path: "More.md" },
    undefined,
    undefined,
    undefined,
    { anchor: "Plan", nonce: 7 },
  );
});

it("lands a file on a Search match and says when it has landed", () => {
  const landed = vi.fn();
  render(
    <WorkspaceSessionProvider workspaceId="private">
      <CanvasFile
        ctx={context()}
        path="site.html"
        revision={0}
        scrollTarget={{ path: "site.html", line: 12, nonce: 4 }}
        onScrollConsumed={landed}
      />
    </WorkspaceSessionProvider>,
  );
  const page = screen.getByRole("button");
  expect(page.getAttribute("data-line")).toBe("12");
  fireEvent.doubleClick(page);
  expect(landed).toHaveBeenCalledWith(4);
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
  expect(links("Fair/Packing.md")).toEqual(["Plan Packing", "Plan Packing", "Plan Packing"]);
  expect(links("Fair/Boxes.md")).toEqual(["Plan Boxes", "Plan Boxes", "Plan Boxes"]);
  // Two notes share a name, so each card's short link means the one beside it.
  expect(links("Fair/Boxes.md", "Shop/Boxes.md")).toEqual([
    "Plan Boxes Shop/Boxes",
    "Plan Boxes Shop/Boxes",
    "Plan Fair/Boxes Boxes",
  ]);
  expect(links("Shop/Boxes.md")).toEqual(["Plan Boxes", "Plan Boxes", "Plan Boxes"]);
  expect(links()).toEqual(["Plan", "Plan", "Plan"]);
});

it("says a file too large to sync is only on this computer", () => {
  vi.stubGlobal("dohcDesktop", { platform: "win32" });
  const note = "Only on this computer. Files over 10 MB don’t sync yet.";
  const widget = (staysHere: boolean) => (
    <WidgetFrame title="Plans" actions={[]}>
      <FileWidget ctx={context()} path="Plans.zip" revision={0} staysHere={staysHere} />
    </WidgetFrame>
  );
  const view = render(widget(true));
  expect(screen.getByText(note)).toBeTruthy();
  view.rerender(widget(false));
  expect(screen.queryByText(note)).toBeNull();
});
