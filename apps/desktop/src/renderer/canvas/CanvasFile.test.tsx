// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasFile } from "./CanvasFile";
import type { CanvasContext } from "./types";

const inspector = vi.hoisted(() => ({ renders: 0 }));
vi.mock("../FileInspector", () => ({
  FileInspector: ({
    path,
    onOpenPath,
    refreshCauses,
    appLookup,
    inAppFolder,
  }: {
    path: string;
    onOpenPath: (path: string) => void;
    refreshCauses: { history: number };
    appLookup?: string;
    inAppFolder?: boolean;
  }) => {
    inspector.renders++;
    return (
      <button
        data-app-lookup={appLookup ?? ""}
        data-in-app={String(Boolean(inAppFolder))}
        onClick={() => onOpenPath("More.md")}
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

it.each(["docx", "DOC", "xls", "xlsx", "pdf"])("opens %s in the document reader", (extension) => {
  const path = "file." + extension;
  render(<CanvasFile ctx={context()} path={path} revision={1} />);
  expect(screen.getByRole("article").textContent).toBe(path);
});

it.each(["md", "html", "csv", "png", "txt"])(
  "keeps the inspector's navigation for %s",
  (extension) => {
    vi.stubGlobal("dohcDesktop", { listSites: vi.fn(async () => ({ sites: [] })) });
    const ctx = context();
    const path = "Note." + extension;
    render(
      <WorkspaceSessionProvider workspaceId="private">
        <CanvasFile ctx={ctx} path={path} revision={3} />
      </WorkspaceSessionProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: path + " 3" }));
    expect(ctx.open).toHaveBeenCalledWith({ kind: "file", path: "More.md" });
  },
);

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

it("keeps app-folder HTML classified as inAppFolder while revalidating after a file revision bump", async () => {
  let resolveSecond!: (value: { sites: Array<{ root: string; title: string }> }) => void;
  const listSites = vi
    .fn()
    .mockResolvedValueOnce({ sites: [{ root: "apps/shop", title: "Shop" }] })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecond = resolve;
        }),
    );
  vi.stubGlobal("dohcDesktop", { listSites });
  const ctx = context();
  const view = render(
    <WorkspaceSessionProvider workspaceId="private">
      <CanvasFile ctx={ctx} path="apps/shop/index.html" revision={1} />
    </WorkspaceSessionProvider>,
  );
  await waitFor(() => expect(screen.getByRole("button").getAttribute("data-in-app")).toBe("true"));
  expect(screen.getByRole("button").getAttribute("data-app-lookup")).toBe("known");

  view.rerender(
    <WorkspaceSessionProvider workspaceId="private">
      <CanvasFile ctx={ctx} path="apps/shop/index.html" revision={2} />
    </WorkspaceSessionProvider>,
  );
  // While the refreshed listSites call is in flight, previous classification stays intact.
  await waitFor(() => expect(listSites).toHaveBeenCalledTimes(2));
  expect(screen.getByRole("button").getAttribute("data-in-app")).toBe("true");
  expect(screen.getByRole("button").getAttribute("data-app-lookup")).toBe("known");

  resolveSecond({ sites: [{ root: "apps/shop", title: "Shop" }] });
  await waitFor(() => expect(screen.getByRole("button").getAttribute("data-in-app")).toBe("true"));
});

it("classifies workspace-root app HTML (site.root === '.') as inAppFolder", async () => {
  vi.stubGlobal("dohcDesktop", {
    listSites: vi.fn(async () => ({ sites: [{ root: ".", title: "Root App" }] })),
  });
  const ctx = context();
  render(
    <WorkspaceSessionProvider workspaceId="private">
      <CanvasFile ctx={ctx} path="pages/detail.html" revision={1} />
    </WorkspaceSessionProvider>,
  );
  await waitFor(() =>
    expect(screen.getByRole("button").getAttribute("data-app-lookup")).toBe("known"),
  );
  expect(screen.getByRole("button").getAttribute("data-in-app")).toBe("true");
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
  ["Clip #2.webm", "video"],
  ["Night.MP4", "video"],
  ["Music.wav", "audio"],
])(
  "uses the authorized media path for %s and drops the source when hidden or closed",
  async (name, tag) => {
    const ctx = context();
    const view = render(
      <div>
        <CanvasFile ctx={ctx} path={"Files/" + name} revision={2} />
      </div>,
    );
    const player = screen.getByLabelText(name);
    expect(player.tagName.toLowerCase()).toBe(tag);
    expect(player.hasAttribute("controls")).toBe(true);
    const url = "dohc-file://private/Files/" + encodeURIComponent(name) + "?v=2&r=0";
    expect(player.getAttribute("src")).toBe(url);
    const container = view.container.firstElementChild!;
    container.setAttribute("inert", "");
    await waitFor(() => expect(player.hasAttribute("src")).toBe(false));
    container.removeAttribute("inert");
    await waitFor(() => expect(player.getAttribute("src")).toBe(url));
    view.unmount();
    expect(player.hasAttribute("src")).toBe(false);
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(2);
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(2);
  },
);

it("retries a failed video with a fresh source", () => {
  render(<CanvasFile ctx={context()} path="Clip.mov" revision={0} />);
  fireEvent.error(screen.getByLabelText("Clip.mov"));
  expect(screen.getByRole("alert").textContent).toContain("Could not play");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(screen.getByLabelText("Clip.mov").getAttribute("src")).toContain("?v=0&r=1");
});

it("locates the original opaque file through the admitted workspace operation", () => {
  const revealExplorerPath = vi.fn(async () => {});
  vi.stubGlobal("dohcDesktop", { revealExplorerPath });
  const path = "Files.v2/Maps/site.abc";
  render(<CanvasFile ctx={context()} path={path} revision={0} />);
  expect(screen.getByText("site.abc")).toBeTruthy();
  expect(screen.getByText("ABC file")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show in folder" }));
  expect(revealExplorerPath).toHaveBeenCalledWith({ workspaceId: "private", path });
});

it("skips re-rendering a file for desk changes it does not read", () => {
  const ctx = { ...context(), files: [{ path: "Note.md", kind: "file" as const }] };
  const view = render(<CanvasFile ctx={ctx} path="Note.md" revision={1} />);
  const before = inspector.renders;
  view.rerender(
    <CanvasFile ctx={{ ...ctx, revision: 7, title: "Renamed" }} path="Note.md" revision={1} />,
  );
  view.rerender(
    <CanvasFile ctx={{ ...ctx, settings: null, folders: [] }} path="Note.md" revision={1} />,
  );
  // A fresh listing array with the same markdown entries (e.g. after an autosave) does not re-render.
  view.rerender(
    <CanvasFile
      ctx={{
        ...ctx,
        files: [
          { path: "Note.md", kind: "file" },
          { path: "Photo.png", kind: "file" },
        ],
      }}
      path="Note.md"
      revision={1}
    />,
  );
  expect(inspector.renders).toBe(before);
  // Adding a markdown file or changing its icon updates knownMarkdownFiles.
  view.rerender(
    <CanvasFile
      ctx={{
        ...ctx,
        files: [
          { path: "Note.md", kind: "file" },
          { path: "Other.md", kind: "file" },
        ],
      }}
      path="Note.md"
      revision={1}
    />,
  );
  expect(inspector.renders).toBe(before + 1);
  // A new canvas folder can change which link reaches a note.
  const withOther = {
    ...ctx,
    files: [
      { path: "Note.md", kind: "file" as const },
      { path: "Other.md", kind: "file" as const },
    ],
  };
  view.rerender(<CanvasFile ctx={withOther} path="Note.md" revision={1} />);
  expect(inspector.renders).toBe(before + 1);
  view.rerender(
    <CanvasFile ctx={{ ...withOther, folders: ["canvas-a1"] }} path="Note.md" revision={1} />,
  );
  expect(inspector.renders).toBe(before + 2);
  view.rerender(<CanvasFile ctx={ctx} path="Note.md" revision={2} />);
  expect(screen.getByRole("button", { name: "Note.md 2" })).toBeTruthy();
});
