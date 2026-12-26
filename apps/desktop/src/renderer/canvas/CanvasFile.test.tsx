// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasFile, FileWidget } from "./CanvasFile";
import { WidgetFrame } from "./WidgetSettings";
import type { CanvasContext } from "./types";
import type { LargeFileSync } from "../../ipc/bridgeContract";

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
    refuseAdd: vi.fn(),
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

it("says how far a file over 10 MB is until other computers have it", () => {
  vi.stubGlobal("dohcDesktop", { platform: "win32" });
  const note = "Syncing… 40%";
  const widget = (sync?: LargeFileSync) => (
    <WidgetFrame title="Plans" actions={[]}>
      <FileWidget ctx={context()} path="Plans.zip" revision={0} sync={sync} />
    </WidgetFrame>
  );
  const view = render(widget({ state: "moving", percent: 40 }));
  expect(screen.getByText(note)).toBeTruthy();
  view.rerender(widget());
  expect(screen.queryByText(note)).toBeNull();
});
