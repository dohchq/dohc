// @vitest-environment jsdom
import { DaemonRefusalError } from "@dohc/workspace-engine-client";
import { ipcWireError } from "../../ipc/errorWords";
import * as graphData from "./graphData";
import {
  act,
  cleanup,
  fireEvent,
  render as renderView,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ChatFileMentionRecord } from "../../ipc/bridgeContract";
import { SHARE_OMITTED_CONNECTIONS, type LinksEdgesResult } from "@dohc/workspace-contracts/links";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { LINK_FLOW } from "./GraphCanvas";
import { GraphView, detectApprovedEdges, linkFlow, searchMatches } from "./GraphView";
import type { GraphNode } from "./graphData";
import { collectionTabPath, siteTabPath } from "./workbenchState";
import { deferred } from "../../testing/deferred";

const render = (ui: ReactNode) =>
  renderView(ui, {
    wrapper: ({ children }) => (
      <WorkspaceSessionProvider workspaceId="ws">{children}</WorkspaceSessionProvider>
    ),
  });

function stubDesktop(desktop: object) {
  vi.stubGlobal("dohcDesktop", {
    linksConnections: vi.fn(async () => SHARE_OMITTED_CONNECTIONS),
    onLocalAppsChanged: vi.fn(() => () => undefined),
    ...desktop,
  });
}

function stubAnimationFrames() {
  let nextHandle = 1;
  let timestamp = 0;
  const callbacks = new Map<number, FrameRequestCallback>();
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((callback: FrameRequestCallback) => {
      const handle = nextHandle;
      nextHandle += 1;
      callbacks.set(handle, callback);
      return handle;
    }),
  );
  vi.stubGlobal(
    "cancelAnimationFrame",
    vi.fn((handle: number) => callbacks.delete(handle)),
  );

  return {
    get pending() {
      return callbacks.size;
    },
    runNext() {
      const entry = callbacks.entries().next().value as [number, FrameRequestCallback] | undefined;
      expect(entry).toBeDefined();
      const [handle, callback] = entry!;
      callbacks.delete(handle);
      timestamp += 16;
      callback(timestamp);
    },
  };
}

function rowPaths(): string[] {
  return screen.getAllByTestId("graph-file-row").map((row) => row.dataset.path ?? "");
}

function stubPages(
  paths: readonly string[],
  links: readonly (readonly [string, string])[],
  desktop: object = {},
) {
  stubDesktop({
    ...desktop,
    linksEdges: vi.fn(async () => ({
      ...page(""),
      files: paths.map((path) => ({ path, objectId: path, title: path })),
      entries: links.map(([source, target], ordinal) => ({
        source,
        target,
        kind: "wikilink" as const,
        ordinal,
      })),
    })),
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("GraphView", () => {
  it("centres the side panel on an open Collection with its records, and opens an app in its tab", async () => {
    stubPages(
      ["Tasks/one.md", "notes.md", "far.md"],
      [
        ["notes.md", "Tasks/one.md"],
        ["far.md", "notes.md"],
      ],
      {
        linksConnections: vi.fn(async () => ({
          scope: "workspace" as const,
          nodes: [
            {
              id: "collection:Tasks",
              kind: "document-collection" as const,
              path: "Tasks",
              title: "Tasks",
              recordCount: 1,
            },
            {
              id: "app:board",
              kind: "app" as const,
              path: "board",
              title: "Board",
              entryPath: null,
            },
          ],
          edges: [
            {
              source: "app:board",
              target: "collection:Tasks",
              kind: "app-uses-data" as const,
              approval: "approved" as const,
            },
          ],
          records: [{ collection: "collection:Tasks", paths: ["Tasks/one.md"] }],
          complete: true,
          mountsCovered: true,
        })),
      },
    );
    const onOpenPath = vi.fn();
    render(
      <GraphView
        workspaceId="ws"
        activePath={collectionTabPath("Tasks")}
        refreshKey="0"
        onOpenPath={onOpenPath}
      />,
    );
    await waitFor(() =>
      expect(rowPaths()).toEqual(["app:board", "collection:Tasks", "Tasks/one.md"]),
    );
    expect(screen.getByTestId("graph-local-badge")).toBeTruthy();
    fireEvent.click(screen.getByText("Board"));
    expect(onOpenPath).toHaveBeenCalledWith(siteTabPath("board"));
  });

  it("asks again for connections while the workspace is still updating, without an error", async () => {
    const linksConnections = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'desktop:links-connections': DaemonRefusalError [OVERLOADED]: Workspace is still updating. Try again.",
        ),
      )
      .mockResolvedValue({
        scope: "workspace",
        nodes: [{ id: "app:board", kind: "app", path: "board", title: "Board", entryPath: null }],
        edges: [],
        records: [],
        complete: true,
        mountsCovered: true,
      });
    stubPages(["a.md"], [], { linksConnections });
    const onError = vi.fn();
    render(
      <GraphView
        workspaceId="ws"
        activePath={null}
        refreshKey="0"
        onOpenPath={vi.fn()}
        onError={onError}
      />,
    );
    await waitFor(() => expect(rowPaths()).toContain("app:board"));
    expect(linksConnections).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });

  it("shows the open page's local graph in the side panel, in title order", async () => {
    stubPages(
      ["alpha.md", "beta.md", "gamma.md", "delta.md", "sketch.excalidraw"],
      [
        ["alpha.md", "beta.md"],
        ["beta.md", "gamma.md"],
        ["delta.md", "gamma.md"],
      ],
    );
    const view = render(
      <GraphView workspaceId="ws" activePath="beta.md" refreshKey="0" onOpenPath={vi.fn()} />,
    );
    await waitFor(() => expect(rowPaths()).toEqual(["alpha.md", "beta.md", "gamma.md"]));
    expect(screen.getAllByTestId("graph-file-row")[1]!.dataset.active).toBe("true");
    expect(screen.getByTestId("graph-canvas").dataset.nodeCount).toBe("3");
    expect(screen.getByTestId("graph-local-badge").textContent).toBe("Local");
    expect(screen.getByTestId("graph-doc-count").textContent).toBe("5 items");

    view.rerender(
      <GraphView workspaceId="ws" activePath="nowhere.md" refreshKey="0" onOpenPath={vi.fn()} />,
    );
    await waitFor(() => expect(rowPaths()).toHaveLength(5));
    expect(screen.queryByTestId("graph-local-badge")).toBeNull();
  });

  it("widens the local graph with its depth setting", async () => {
    stubPages(
      ["a.md", "b.md", "c.md", "d.md"],
      [
        ["a.md", "b.md"],
        ["b.md", "c.md"],
        ["c.md", "d.md"],
      ],
    );
    render(<GraphView workspaceId="ws" activePath="a.md" refreshKey="0" onOpenPath={vi.fn()} />);
    await waitFor(() => expect(rowPaths()).toEqual(["a.md", "b.md"]));
    fireEvent.click(screen.getByTestId("graph-settings-toggle"));
    fireEvent.change(screen.getByRole("slider", { name: "Depth" }), { target: { value: "3" } });
    await waitFor(() => expect(rowPaths()).toEqual(["a.md", "b.md", "c.md", "d.md"]));
  });

  it("opens a row's file and lights its node while the row has focus", async () => {
    stubPages(["alpha.md", "beta.md"], [["alpha.md", "beta.md"]]);
    const onOpenPath = vi.fn();
    render(
      <GraphView workspaceId="ws" activePath="alpha.md" refreshKey="0" onOpenPath={onOpenPath} />,
    );
    await waitFor(() => expect(rowPaths()).toEqual(["alpha.md", "beta.md"]));
    const beta = screen.getAllByTestId("graph-file-row")[1]!;
    fireEvent.focus(beta);
    const description = screen.getByTestId("graph-focused-node");
    expect(screen.getByTestId("graph-canvas").getAttribute("aria-describedby")).toBe(
      description.id,
    );
    expect(description.textContent).toBe("beta.md, Page, 1 link");
    fireEvent.click(beta);
    expect(onOpenPath).toHaveBeenCalledWith("beta.md");
  });

  it("lights a hovered row's node without speaking, and keeps a focused row's words", async () => {
    stubPages(["alpha.md", "beta.md"], [["alpha.md", "beta.md"]]);
    render(
      <GraphView workspaceId="ws" activePath="alpha.md" refreshKey="0" onOpenPath={vi.fn()} />,
    );
    await waitFor(() => expect(rowPaths()).toEqual(["alpha.md", "beta.md"]));
    const [alpha, beta] = screen.getAllByTestId("graph-file-row");
    const canvas = screen.getByTestId("graph-canvas");
    const description = screen.getByTestId("graph-focused-node");
    fireEvent.mouseEnter(beta!);
    expect(canvas.dataset.hovered).toBe("beta.md");
    expect(description.textContent).toBe("");
    expect(canvas.getAttribute("aria-describedby")).toBeNull();
    fireEvent.mouseLeave(beta!);
    expect(canvas.dataset.hovered).toBe("");

    fireEvent.focus(alpha!);
    fireEvent.mouseEnter(beta!);
    expect(canvas.dataset.hovered).toBe("alpha.md");
    expect(description.textContent).toBe("alpha.md, Page, 1 link");
  });

  it("lights the search's active option without speaking", async () => {
    stubPages(["alpha.md", "beta.md", "gamma.md"], [["alpha.md", "beta.md"]]);
    const user = userEvent.setup();
    render(
      <GraphView
        workspaceId="ws"
        activePath={null}
        refreshKey="0"
        variant="page"
        onOpenPath={vi.fn()}
      />,
    );
    const canvas = await screen.findByTestId("graph-canvas");
    await waitFor(() => expect(canvas.dataset.nodeCount).toBe("3"));
    await user.type(screen.getByTestId("graph-search"), "a");
    const options = await screen.findAllByTestId("graph-search-option");
    expect(options.length).toBeGreaterThan(1);
    fireEvent.mouseEnter(options[1]!);
    expect(canvas.dataset.hovered).toBe(options[1]!.dataset.path);
    expect(screen.getByTestId("graph-focused-node").textContent).toBe("");
    expect(canvas.getAttribute("aria-describedby")).toBeNull();
  });

  it("suggests only what matches the typed search while the drawn graph lags", () => {
    const sources = ["alpha.md", "gamma.md"].map(
      (path) =>
        ({
          path,
          filePath: path,
          kind: "file",
          title: path,
          incoming: 0,
          outgoing: 0,
        }) satisfies GraphNode,
    );
    const lagging = {
      sources,
      nodes: sources.map(({ path, title }) => ({
        path,
        title,
        kind: "Page",
        shape: "circle" as const,
        degree: 0,
      })),
    };
    expect(searchMatches(lagging, "gam").map(({ node, index }) => [node.path, index])).toEqual([
      ["gamma.md", 1],
    ]);
    expect(searchMatches(lagging, "zzz")).toEqual([]);
    expect(searchMatches(lagging, "  ")).toEqual([]);
    expect(searchMatches(lagging, "A", 1).map(({ node }) => node.path)).toEqual(["alpha.md"]);
  });

  it("finds a file by search in the full graph and opens it with Enter", async () => {
    stubPages(["alpha.md", "beta.md", "gamma.md"], [["alpha.md", "beta.md"]]);
    const onOpenPath = vi.fn();
    const user = userEvent.setup();
    render(
      <GraphView
        workspaceId="ws"
        activePath={null}
        refreshKey="0"
        variant="page"
        onOpenPath={onOpenPath}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("graph-canvas").dataset.nodeCount).toBe("3"));
    await user.type(screen.getByTestId("graph-search"), "gam");
    await waitFor(() =>
      expect(
        screen.getAllByTestId("graph-search-option").map((option) => option.dataset.path),
      ).toEqual(["gamma.md"]),
    );
    expect(screen.getByTestId("graph-canvas").dataset.nodeCount).toBe("1");
    expect(screen.getByTestId("graph-doc-count").textContent).toBe("1 of 3 items");
    await user.keyboard("{Enter}");
    expect(onOpenPath).toHaveBeenCalledWith("gamma.md");
    await user.clear(screen.getByTestId("graph-search"));
    await user.type(screen.getByTestId("graph-search"), "zzz");
    expect(await screen.findByText('No items match "zzz".')).toBeTruthy();
  });

  it("moves keyboard focus onto the graph's nodes and opens one with Enter", async () => {
    stubPages(
      ["alpha.md", "beta.md", "gamma.md"],
      [
        ["alpha.md", "beta.md"],
        ["gamma.md", "beta.md"],
      ],
    );
    const onOpenPath = vi.fn();
    render(
      <GraphView
        workspaceId="ws"
        activePath={null}
        refreshKey="0"
        variant="page"
        onOpenPath={onOpenPath}
      />,
    );
    const canvas = await screen.findByTestId("graph-canvas");
    await waitFor(() => expect(canvas.dataset.nodeCount).toBe("3"));
    canvas.focus();
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    expect(screen.getByTestId("graph-focused-node").textContent).toBe("beta.md, Page, 2 links");
    fireEvent.keyDown(canvas, { key: "Enter" });
    expect(onOpenPath).toHaveBeenCalledWith("beta.md");
    fireEvent.keyDown(canvas, { key: "Escape" });
    expect(canvas.getAttribute("aria-describedby")).toBeNull();
  });

  it("names a focused node's kind, and says nothing on hover", async () => {
    stubPages(["sketch.excalidraw", "alpha.md"], [["alpha.md", "sketch.excalidraw"]]);
    // A real size before mount, so the layout spreads the nodes apart.
    const size = vi
      .spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 400, 300));
    onTestFinished(() => size.mockRestore());
    render(
      <GraphView
        workspaceId="ws"
        activePath={null}
        refreshKey="0"
        variant="page"
        onOpenPath={vi.fn()}
      />,
    );
    const canvas = await screen.findByTestId("graph-canvas");
    await waitFor(() => expect(canvas.dataset.nodeCount).toBe("2"));
    const description = screen.getByTestId("graph-focused-node");
    const hoverSomeNode = (except = "") => {
      for (let y = 0; y < 300; y += 3)
        for (let x = 0; x < 400; x += 3) {
          fireEvent.pointerMove(canvas, { clientX: x, clientY: y, pointerId: 1 });
          if (canvas.dataset.hovered && canvas.dataset.hovered !== except)
            return canvas.dataset.hovered;
        }
      return "";
    };
    expect(hoverSomeNode()).not.toBe("");
    expect(description.textContent).toBe("");
    expect(canvas.getAttribute("aria-describedby")).toBeNull();

    canvas.focus();
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    const focused = description.textContent;
    expect(["sketch.excalidraw, Drawing, 1 link", "alpha.md, Page, 1 link"]).toContain(focused);
    const focusedPath = focused!.split(",")[0]!;
    const other = hoverSomeNode(focusedPath);
    expect(other).not.toBe("");
    expect(other).not.toBe(focusedPath);
    expect(description.textContent).toBe(focused);
  });

  it("marks the open page on the full graph", async () => {
    stubPages(["a.md", "b.md"], [["a.md", "b.md"]]);
    render(
      <GraphView
        workspaceId="ws"
        activePath="b.md"
        refreshKey="0"
        variant="page"
        onOpenPath={vi.fn()}
      />,
    );
    const canvas = await screen.findByTestId("graph-canvas");
    expect(canvas.dataset.activePath).toBe("b.md");
    await waitFor(() => expect(canvas.dataset.linkCount).toBe("1"));
  });

  it("hides a kind and orphans from the settings, and says how many are shown", async () => {
    stubPages(
      ["a.md", "b.md", "plan.excalidraw", "alone.md"],
      [
        ["a.md", "b.md"],
        ["a.md", "plan.excalidraw"],
      ],
    );
    render(
      <GraphView
        workspaceId="ws-filters"
        activePath={null}
        refreshKey="0"
        variant="page"
        onOpenPath={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("graph-canvas").dataset.nodeCount).toBe("4"));
    fireEvent.click(screen.getByTestId("graph-settings-toggle"));
    fireEvent.click(screen.getByRole("switch", { name: "Show sketch nodes" }));
    await waitFor(() =>
      expect(screen.getByTestId("graph-doc-count").textContent).toBe("3 of 4 items"),
    );
    expect(screen.getByTestId("graph-link-count").textContent).toBe("1 of 2 links");
    fireEvent.click(screen.getByRole("switch", { name: "Show items with no links" }));
    await waitFor(() => expect(screen.getByTestId("graph-canvas").dataset.nodeCount).toBe("2"));
  });

  it("shows arrows until they are turned off", async () => {
    stubPages(["a.md", "b.md"], [["a.md", "b.md"]]);
    render(
      <GraphView
        workspaceId="ws-arrows"
        activePath={null}
        refreshKey="0"
        variant="page"
        onOpenPath={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("graph-canvas").dataset.nodeCount).toBe("2"));
    fireEvent.click(screen.getByTestId("graph-settings-toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Display" }));
    const arrows = screen.getByRole("switch", { name: "Arrows" });
    expect(arrows.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(arrows);
    expect(screen.getByRole("switch", { name: "Arrows" }).getAttribute("aria-checked")).toBe(
      "false",
    );
  });

  it("groups the digits of large counts", async () => {
    stubPages(
      Array.from({ length: 1200 }, (_, index) => `note-${index}.md`),
      [],
    );
    render(
      <GraphView
        workspaceId="ws"
        activePath={null}
        refreshKey="0"
        variant="page"
        onOpenPath={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("graph-doc-count").textContent).toBe(
        `${(1200).toLocaleString()} items`,
      ),
    );
  });

  it("offers Try again when the first read fails", async () => {
    const linksEdges = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(page("a.md"));
    const onError = vi.fn();
    stubDesktop({ linksEdges });
    render(
      <GraphView
        workspaceId="ws"
        activePath={null}
        refreshKey="0"
        variant="page"
        onOpenPath={vi.fn()}
        onError={onError}
      />,
    );
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    fireEvent.click(
      within(await screen.findByTestId("graph-retry")).getByRole("button", { name: "Try again" }),
    );
    await waitFor(() => expect(screen.getByTestId("graph-canvas").dataset.nodeCount).toBe("1"));
    expect(screen.queryByTestId("graph-retry")).toBeNull();
  });

  it("paints the first page before continuing and deduplicates visible degrees", async () => {
    const frames = stubAnimationFrames();
    const second = deferred<LinksEdgesResult>();
    const linksEdges = vi
      .fn()
      .mockResolvedValueOnce(page("a.md", "next"))
      .mockImplementation(() => second.promise);
    stubDesktop({ linksEdges });
    render(<GraphView workspaceId="ws" activePath={null} refreshKey="0" onOpenPath={vi.fn()} />);
    expect(await screen.findAllByText("a.md")).toBeTruthy();
    expect(linksEdges).toHaveBeenCalledOnce();
    expect(screen.getByText("Gathering linked mentions…").textContent).toBe(
      "Gathering linked mentions…",
    );
    act(() => {
      while (frames.pending) frames.runNext();
    });
    await waitFor(() => expect(linksEdges).toHaveBeenCalledTimes(2));
    await act(async () =>
      second.resolve({
        ...page("isolated.md"),
        entries: [
          { source: "a.md", target: "b.md", kind: "wikilink", ordinal: 0 },
          { source: "a.md", target: "b.md", kind: "wikilink", ordinal: 1 },
        ],
      }),
    );
    await waitFor(() => expect(screen.getByTestId("graph-doc-count").textContent).toBe("3 items"));
    expect(screen.getByTestId("graph-link-count").textContent).toBe("1 link");
    // The counts truncate together in a narrow panel, so their tooltip holds both.
    expect(screen.getByTestId("graph-doc-count").parentElement?.title).toBe("3 items · 1 link");
    const row = screen.getAllByTestId("graph-file-row").find((row) => row.dataset.path === "a.md")!;
    expect(row.textContent).toBe("a.md1");
    expect(screen.queryByText("Gathering linked mentions…")).toBeNull();
  });

  it("rejects late workspace pages and routes a failed refresh to Notices with retry", async () => {
    const late = deferred<LinksEdgesResult>();
    const linksEdges = vi
      .fn()
      .mockImplementation(({ workspaceId }) =>
        workspaceId === "a" ? late.promise : Promise.resolve(page("b.md")),
      );
    const onError = vi.fn();
    stubDesktop({ linksEdges });
    const props = { activePath: null, refreshKey: "0", onOpenPath: vi.fn(), onError };
    const view = render(<GraphView {...props} workspaceId="a" />);
    view.rerender(<GraphView {...props} workspaceId="b" />);
    expect(await screen.findAllByText("b.md")).toBeTruthy();
    await act(async () => late.resolve(page("late.md")));
    expect(screen.queryByText("late.md")).toBeNull();
    linksEdges.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByLabelText("Refresh graph"));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(screen.getAllByText("b.md")).toBeTruthy();
    linksEdges.mockResolvedValue(page("recovered.md"));
    act(() => onError.mock.calls[0]![2]());
    expect(await screen.findAllByText("recovered.md")).toBeTruthy();
  });

  it("leaves terminal unchecked coverage visible without polling", async () => {
    const linksEdges = vi.fn(async () => ({
      ...page("a.md"),
      complete: false,
      unchecked: ["a.md"],
    }));
    stubDesktop({ linksEdges });
    render(<GraphView workspaceId="ws" activePath={null} refreshKey="0" onOpenPath={vi.fn()} />);
    expect(await screen.findAllByText("a.md")).toBeTruthy();
    expect(screen.queryByText("Gathering linked mentions…")).toBeNull();
    expect(screen.getByTestId("graph-unresolved-count").getAttribute("aria-label")).toContain(
      "1 unchecked",
    );
    expect(linksEdges).toHaveBeenCalledOnce();
  });

  it("bounds index-building refreshes and cancels them on unmount", async () => {
    vi.useFakeTimers();
    try {
      const linksEdges = vi.fn(async () => ({
        ...page("a.md"),
        complete: false,
        indexBuilding: true,
      }));
      stubDesktop({ linksEdges });
      const view = render(
        <GraphView workspaceId="ws" activePath={null} refreshKey="0" onOpenPath={vi.fn()} />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20000);
      });
      expect(linksEdges).toHaveBeenCalledTimes(6);
      view.unmount();
      await vi.advanceTimersByTimeAsync(20000);
      expect(linksEdges).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps loading while the engine's store is busy, then draws the graph", async () => {
    vi.useFakeTimers();
    try {
      const busy = () =>
        new Error(
          "Error invoking remote method 'desktop:links-edges': DaemonRefusalError [OVERLOADED]: engine-store-busy",
        );
      const linksEdges = vi.fn();
      for (let refusal = 0; refusal < 5; refusal++) linksEdges.mockRejectedValueOnce(busy());
      linksEdges.mockResolvedValue(page("a.md"));
      const onError = vi.fn();
      stubDesktop({ linksEdges });
      render(
        <GraphView
          workspaceId="ws"
          activePath={null}
          refreshKey="0"
          variant="page"
          onOpenPath={vi.fn()}
          onError={onError}
        />,
      );
      // It asks again after 250, 500 and 1000 ms, then every 2 s.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(linksEdges).toHaveBeenCalledTimes(5);
      expect(screen.getByTestId("graph-view").dataset.state).toBe("loading");
      expect(screen.getByText("Gathering linked mentions…")).toBeTruthy();
      expect(screen.queryByTestId("graph-retry")).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(750);
      });
      expect(linksEdges).toHaveBeenCalledTimes(6);
      expect(screen.getByTestId("graph-canvas").dataset.nodeCount).toBe("1");
      expect(onError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops asking a busy engine once the Graph closes", async () => {
    vi.useFakeTimers();
    try {
      const linksEdges = vi.fn(async () => {
        throw new Error(
          "Error invoking remote method 'desktop:links-edges': DaemonRefusalError [OVERLOADED]: engine-store-busy",
        );
      });
      stubDesktop({ linksEdges });
      const view = render(
        <GraphView workspaceId="ws" activePath={null} refreshKey="0" onOpenPath={vi.fn()} />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      const asked = linksEdges.mock.calls.length;
      view.unmount();
      await vi.advanceTimersByTimeAsync(20000);
      expect(linksEdges).toHaveBeenCalledTimes(asked);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps file edges usable after chat failure and ignores a late disabled chat answer", async () => {
    const chat = deferred<{ entries: ChatFileMentionRecord[] }>();
    const linksEdges = vi.fn(async () => page("a.md"));
    const chatFileMentionsPage = vi.fn(() => chat.promise);
    const onError = vi.fn();
    stubDesktop({ linksEdges, chatFileMentionsPage });
    render(
      <GraphView
        workspaceId="ws"
        activePath={null}
        refreshKey="0"
        onOpenPath={vi.fn()}
        onError={onError}
        chatMentionsAvailable
      />,
    );
    expect(await screen.findAllByText("a.md")).toBeTruthy();
    fireEvent.click(screen.getByTestId("graph-chat-mentions-toggle"));
    await waitFor(() => expect(chatFileMentionsPage).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("graph-chat-mentions-toggle"));
    await act(async () => chat.reject(new Error("chat offline")));
    expect(onError).not.toHaveBeenCalled();
    expect(screen.getAllByText("a.md")).toBeTruthy();
    chatFileMentionsPage.mockRejectedValue(new Error("chat offline"));
    fireEvent.click(screen.getByTestId("graph-chat-mentions-toggle"));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(screen.getAllByText("a.md")).toBeTruthy();
  });
  it("keeps the drawn graph through every page of a refresh", async () => {
    const next = deferred<LinksEdgesResult>();
    const linksEdges = vi
      .fn()
      .mockResolvedValueOnce(page("old.md"))
      .mockResolvedValueOnce(page("replacement.md", "next"))
      .mockReturnValueOnce(next.promise);
    stubDesktop({ linksEdges });
    render(<GraphView workspaceId="ws" activePath={null} refreshKey="0" onOpenPath={vi.fn()} />);
    await screen.findAllByText("old.md");
    fireEvent.click(screen.getByLabelText("Refresh graph"));
    await waitFor(() => expect(linksEdges).toHaveBeenCalledTimes(3));
    expect(screen.getAllByText("old.md")).toBeTruthy();
    expect(screen.queryByText("replacement.md")).toBeNull();
    await act(async () => next.resolve(page("last.md")));
    await screen.findAllByText("replacement.md");
    expect(screen.queryByText("old.md")).toBeNull();
    expect(screen.getAllByText("last.md")).toBeTruthy();
  });

  it.each([false, true])(
    "restarts a changed-source cursor once; repeated rejection=%s",
    async (repeated) => {
      const frames = stubAnimationFrames();
      const changed = new Error("DaemonRefusalError [CONFLICT]: links-edges-source-changed");
      const linksEdges = vi
        .fn()
        .mockResolvedValueOnce(page("a.md", "cursor"))
        .mockRejectedValueOnce(changed)
        .mockResolvedValueOnce(page("fresh.md", "fresh-cursor"));
      if (repeated) linksEdges.mockRejectedValueOnce(changed);
      else linksEdges.mockResolvedValueOnce(page("last.md"));
      const onError = vi.fn();
      stubDesktop({ linksEdges });
      render(
        <GraphView
          workspaceId="ws"
          activePath={null}
          refreshKey="0"
          onOpenPath={vi.fn()}
          onError={onError}
        />,
      );
      await screen.findAllByText("a.md");
      await act(async () => {
        while (frames.pending) frames.runNext();
      });
      await waitFor(() => expect(linksEdges).toHaveBeenCalledTimes(4));
      expect(linksEdges.mock.calls.map(([input]) => input.cursor)).toEqual([
        undefined,
        "cursor",
        undefined,
        "fresh-cursor",
      ]);
      if (repeated) {
        await waitFor(() => expect(onError).toHaveBeenCalledOnce());
        expect(screen.getAllByText("a.md")).toBeTruthy();
      } else {
        await screen.findAllByText("last.md");
        expect(screen.queryByText("a.md")).toBeNull();
        expect(onError).not.toHaveBeenCalled();
      }
    },
  );

  it("requests one chat batch for drawn files and joins non-Markdown targets once", async () => {
    const mention = {
      attachment: { objectId: "svg", pathHint: "picture.svg" },
      thread: { id: "thread", title: "Picture discussion" },
    } as ChatFileMentionRecord;
    const linksEdges = vi.fn(async () => ({
      ...page("a.md"),
      entries: [{ source: "a.md", target: "picture.svg", kind: "markdown" as const, ordinal: 0 }],
    }));
    const chatFileMentionsPage = vi.fn(async () => ({ entries: [mention] }));
    stubDesktop({ linksEdges, chatFileMentionsPage });
    const { rerender } = render(
      <GraphView
        workspaceId="ws"
        activePath={null}
        refreshKey="0"
        onOpenPath={vi.fn()}
        chatMentionsAvailable
      />,
    );
    await screen.findAllByText("a.md");
    fireEvent.click(screen.getByTestId("graph-chat-mentions-toggle"));
    await screen.findAllByText("Picture discussion");
    expect(chatFileMentionsPage).toHaveBeenCalledOnce();
    expect(chatFileMentionsPage).toHaveBeenCalledWith({ workspaceId: "ws" });
    expect(screen.getByTestId("graph-link-count").textContent).toBe("2 links");
    for (const activePath of ["a.md", "picture.svg"]) {
      rerender(
        <GraphView
          workspaceId="ws"
          activePath={activePath}
          refreshKey="0"
          onOpenPath={vi.fn()}
          chatMentionsAvailable
        />,
      );
      await screen.findAllByText("Picture discussion");
    }
    expect(chatFileMentionsPage).toHaveBeenCalledOnce();
  });

  it("keeps the chat overlay while a refreshed file walk is pending", async () => {
    const held = deferred<LinksEdgesResult>();
    const linksEdges = vi.fn().mockResolvedValue(page("a.md"));
    const chatFileMentionsPage = vi.fn(async () => ({
      entries: [
        {
          attachment: { objectId: "a.md", pathHint: "a.md" },
          thread: { id: "thread", title: "Discussion" },
        } as ChatFileMentionRecord,
      ],
    }));
    stubDesktop({ linksEdges, chatFileMentionsPage });
    render(
      <GraphView
        workspaceId="ws"
        activePath={null}
        refreshKey="0"
        onOpenPath={vi.fn()}
        chatMentionsAvailable
      />,
    );
    await screen.findAllByText("a.md");
    fireEvent.click(screen.getByTestId("graph-chat-mentions-toggle"));
    await screen.findAllByText("Discussion");
    linksEdges.mockReturnValueOnce(held.promise);
    fireEvent.click(screen.getByLabelText("Refresh graph"));
    await screen.findByText("Gathering linked mentions…");
    expect(screen.getAllByText("Discussion")).toBeTruthy();
    expect(chatFileMentionsPage).toHaveBeenCalledOnce();
    await act(async () => held.resolve(page("a.md")));
    await waitFor(() => expect(chatFileMentionsPage).toHaveBeenCalledTimes(2));
  });
});

function page(path: string, nextCursor: string | null = null): LinksEdgesResult {
  return {
    versionId: "main",
    files: [{ path, objectId: path, title: path }],
    entries: [],
    unchecked: [],
    complete: true,
    indexBuilding: false,
    mountsCovered: true,
    nextCursor,
  };
}

it("paints the first chat page, continues once, and deduplicates attachments across pages", async () => {
  const overlay = vi.spyOn(graphData, "withChatMentions");
  try {
    const later = deferred<unknown>();
    const row = (id: string, title: string) =>
      ({
        attachment: { attachmentId: id, objectId: "a.md", pathHint: "a.md" },
        thread: { id, title },
      }) as ChatFileMentionRecord;
    const first = row("one", "First discussion"),
      second = row("two", "Second discussion");
    const chatFileMentionsPage = vi
      .fn()
      .mockResolvedValueOnce({ entries: [first], nextCursor: "next" })
      .mockReturnValueOnce(later.promise);
    stubDesktop({
      linksEdges: vi.fn(async () => page("a.md")),
      chatFileMentionsPage,
    });
    render(
      <GraphView
        workspaceId="ws"
        activePath={null}
        refreshKey="0"
        onOpenPath={vi.fn()}
        chatMentionsAvailable
      />,
    );
    await screen.findAllByText("a.md");
    fireEvent.click(screen.getByTestId("graph-chat-mentions-toggle"));
    await screen.findAllByText("First discussion");
    await waitFor(() => expect(chatFileMentionsPage).toHaveBeenCalledTimes(2));
    expect(chatFileMentionsPage.mock.calls.map(([input]) => input)).toEqual([
      { workspaceId: "ws" },
      { workspaceId: "ws", cursor: "next" },
    ]);
    expect(screen.getByText("Gathering linked mentions…")).toBeTruthy();
    await act(async () => later.resolve({ entries: [first, second], nextCursor: null }));
    await screen.findAllByText("Second discussion");
    expect(screen.getByTestId("graph-link-count").textContent).toBe("2 links");
    expect(overlay.mock.lastCall?.[1]).toHaveLength(2);
    expect(screen.queryByText("Gathering linked mentions…")).toBeNull();
  } finally {
    overlay.mockRestore();
  }
});
it("discards a continuation after the chat toggle is disabled", async () => {
  const later = deferred<unknown>();
  const chatFileMentionsPage = vi
    .fn()
    .mockResolvedValueOnce({ entries: [], nextCursor: "next" })
    .mockReturnValueOnce(later.promise);
  stubDesktop({
    linksEdges: vi.fn(async () => page("a.md")),
    chatFileMentionsPage,
  });
  render(
    <GraphView
      workspaceId="ws"
      activePath={null}
      refreshKey="0"
      onOpenPath={vi.fn()}
      chatMentionsAvailable
    />,
  );
  await screen.findAllByText("a.md");
  fireEvent.click(screen.getByTestId("graph-chat-mentions-toggle"));
  await waitFor(() => expect(chatFileMentionsPage).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByTestId("graph-chat-mentions-toggle"));
  await act(async () =>
    later.resolve({
      entries: [
        {
          attachment: { attachmentId: "late", objectId: "a.md", pathHint: "a.md" },
          thread: { id: "late", title: "Late discussion" },
        },
      ],
      nextCursor: "third",
    }),
  );
  expect(screen.queryByText("Late discussion")).toBeNull();
  expect(chatFileMentionsPage).toHaveBeenCalledTimes(2);
});

it.each(["chat-mention-access-changed", "chat-mention-version-changed"])(
  "clears chat rows for %s, restarts once, then reports a repeated change",
  async (reason) => {
    const changed = deferred<unknown>(),
      restarted = deferred<unknown>();
    const row = {
      attachment: { attachmentId: "old", objectId: "a.md", pathHint: "a.md" },
      thread: { id: "old", title: "Old access" },
    };
    const chatFileMentionsPage = vi
      .fn()
      .mockResolvedValueOnce({ entries: [row], nextCursor: "old-cursor" })
      .mockReturnValueOnce(changed.promise)
      .mockReturnValueOnce(restarted.promise);
    const onError = vi.fn();
    stubDesktop({
      linksEdges: vi.fn(async () => page("a.md")),
      chatFileMentionsPage,
    });
    render(
      <GraphView
        workspaceId="ws"
        activePath={null}
        refreshKey="0"
        onOpenPath={vi.fn()}
        onError={onError}
        chatMentionsAvailable
      />,
    );
    await screen.findAllByText("a.md");
    fireEvent.click(screen.getByTestId("graph-chat-mentions-toggle"));
    await screen.findAllByText("Old access");
    await waitFor(() => expect(chatFileMentionsPage).toHaveBeenCalledTimes(2));
    await act(async () =>
      changed.reject(
        new Error(
          `Error invoking remote method 'desktop:chat-file-mentions-page': ${String(ipcWireError(new DaemonRefusalError({ code: "CONFLICT", message: reason, retry: "no" }, null)))}`,
        ),
      ),
    );
    await waitFor(() => expect(chatFileMentionsPage).toHaveBeenCalledTimes(3));
    expect(chatFileMentionsPage.mock.calls[2]![0]).toEqual({ workspaceId: "ws" });
    expect(screen.queryByText("Old access")).toBeNull();
    expect(onError).not.toHaveBeenCalled();
    await act(async () =>
      restarted.reject(
        new Error(
          `Error invoking remote method 'desktop:chat-file-mentions-page': ${String(ipcWireError(new DaemonRefusalError({ code: "CONFLICT", message: reason, retry: "no" }, null)))}`,
        ),
      ),
    );
    expect(onError).toHaveBeenCalledOnce();
    expect(chatFileMentionsPage).toHaveBeenCalledTimes(3);
    expect(screen.getAllByText("a.md").length).toBeGreaterThan(0);
  },
);

describe("structural kind hues and approval surge", () => {
  const mixedConnections = (approval: "requested" | "approved") => ({
    scope: "workspace" as const,
    nodes: [
      {
        id: "collection:Tasks",
        kind: "document-collection" as const,
        path: "Tasks",
        title: "Tasks",
        recordCount: 1,
      },
      {
        id: "app:board",
        kind: "app" as const,
        path: "board",
        title: "Board",
        entryPath: null,
      },
      {
        id: "automation:triage",
        kind: "automation" as const,
        path: "Tasks/.dohc/automations/triage.json",
        title: "Triage",
        automationId: "triage",
        enabled: true,
      },
      {
        id: "dataset:ledger",
        kind: "dataset" as const,
        path: "ledger",
        title: "Ledger",
        datasetId: "ds-1",
        firstTableId: "t-1",
      },
      {
        id: "group:ops",
        kind: "group" as const,
        channelId: "ch-1",
        title: "Ops",
      },
    ],
    edges: [
      {
        source: "app:board",
        target: "collection:Tasks",
        kind: "app-uses-data" as const,
        approval,
      },
    ],
    records: [],
    complete: true,
    mountsCovered: true,
  });

  it("tints structural kinds across Filters, Rows, and Search until a non-empty Color rule is set", async () => {
    const user = userEvent.setup();
    stubPages(["note.md"], [], {
      linksConnections: vi.fn(async () => mixedConnections("approved")),
    });
    const view = render(
      <GraphView
        workspaceId="ws-hues"
        activePath={null}
        refreshKey="0"
        variant="panel"
        onOpenPath={vi.fn()}
      />,
    );
    await waitFor(() => expect(rowPaths()).toContain("app:board"));
    const rowSvg = (path: string) =>
      screen
        .getAllByTestId("graph-file-row")
        .find((row) => row.dataset.path === path)!
        .querySelector("svg")!
        .getAttribute("class") ?? "";
    expect(rowSvg("collection:Tasks")).toContain("text-hue-teal");
    expect(rowSvg("app:board")).toContain("text-hue-indigo");
    expect(rowSvg("automation:triage")).toContain("text-hue-amber");
    expect(rowSvg("dataset:ledger")).toContain("text-hue-plum");
    expect(rowSvg("group:ops")).toContain("text-hue-rose");
    expect(rowSvg("note.md")).toContain("text-subtle");

    fireEvent.click(screen.getByTestId("graph-settings-toggle"));
    const filterSvg = (label: string) =>
      screen
        .getByRole("switch", { name: label })
        .parentElement!.querySelector("svg")!
        .getAttribute("class") ?? "";
    expect(filterSvg("Show app nodes")).toContain("text-hue-indigo");
    expect(filterSvg("Show page nodes")).toContain("text-subtle");

    fireEvent.click(screen.getByRole("button", { name: "Color rules" }));
    fireEvent.click(screen.getByRole("button", { name: "New color rule" }));
    expect(rowSvg("app:board")).toContain("text-hue-indigo");
    expect(filterSvg("Show app nodes")).toContain("text-hue-indigo");

    await user.type(screen.getByPlaceholderText("Name or folder"), "note");
    expect(rowSvg("note.md")).toContain("text-hue-teal");
    expect(rowSvg("app:board")).toContain("text-subtle");
    expect(filterSvg("Show app nodes")).toContain("text-subtle");

    view.rerender(
      <GraphView
        workspaceId="ws-hues-page"
        activePath={null}
        refreshKey="0"
        variant="page"
        onOpenPath={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("graph-canvas").dataset.nodeCount).toBe("6"));
    await user.type(screen.getByTestId("graph-search"), "Board");
    const option = await screen.findByTestId("graph-search-option");
    expect(option.querySelector("svg")!.getAttribute("class")).toContain("text-hue-indigo");
  });

  it("gives each kind of connection its own ambient motion", () => {
    const flow = (kind: graphData.GraphEdge["kind"], approval?: "approved" | "requested") =>
      linkFlow({ source: "a", target: "b", kind, approval });
    expect(flow("wikilink")).toBe(LINK_FLOW.link);
    expect(flow("markdown")).toBe(LINK_FLOW.link);
    expect(flow("app-uses-data", "approved")).toBe(LINK_FLOW.data);
    expect(flow("relation")).toBe(LINK_FLOW.data);
    expect(flow("automation-trigger")).toBe(LINK_FLOW.automation);
    expect(flow("automation-action")).toBe(LINK_FLOW.automation);
    expect(flow("automation-runs-file")).toBe(LINK_FLOW.automation);
    expect(flow("app-uses-data", "requested")).toBe(LINK_FLOW.pending);
    expect(flow("chat-mentions-file")).toBe(LINK_FLOW.chat);
    expect(flow("chat-mentions-heading")).toBe(LINK_FLOW.chat);
    expect(flow("heading-in-file")).toBe(LINK_FLOW.still);
    expect(flow("record-in-collection")).toBe(LINK_FLOW.still);
  });

  it("detects approved edges and gates the live surge on onLocalAppsChanged", async () => {
    expect(
      detectApprovedEdges(new Set([JSON.stringify(["app:a:1", "collection:b"])]), [
        { source: "app:a:1", target: "collection:b", kind: "app-uses-data", approval: "approved" },
        {
          source: "app:other",
          target: "collection:b",
          kind: "app-uses-data",
          approval: "approved",
        },
        { source: "app:a:1", target: "collection:b", kind: "relation" },
      ]),
    ).toEqual([["app:a:1", "collection:b"]]);

    const frames = stubAnimationFrames();
    const arcCalls: unknown[][] = [];
    const ctxStub = new Proxy(
      {
        arc: (...args: unknown[]) => arcCalls.push(args),
        measureText: (t: string) => ({ width: t.length * 7 }),
        createRadialGradient: () => ({ addColorStop: () => undefined }),
      },
      {
        get: (target, prop) =>
          prop in target ? target[prop as keyof typeof target] : () => undefined,
      },
    );
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(ctxStub as unknown as CanvasRenderingContext2D);
    onTestFinished(() => getContext.mockRestore());

    let localAppsListener: ((event: { workspaceId: string }) => void) | null = null;
    const responses = Array.from({ length: 6 }, () =>
      deferred<ReturnType<typeof mixedConnections>>(),
    );
    let callIndex = 0;
    const linksConnections = vi.fn(() => responses[callIndex++]!.promise);
    const onError = vi.fn();
    stubPages(["note.md"], [], {
      linksConnections,
      chatFileMentionsPage: vi.fn(async () => ({ entries: [] })),
      onLocalAppsChanged: vi.fn((cb: (event: { workspaceId: string }) => void) => {
        localAppsListener = cb;
        return () => {
          localAppsListener = null;
        };
      }),
    });

    const view = render(
      <GraphView
        workspaceId="ws-surge"
        activePath={null}
        refreshKey="0"
        variant="page"
        onOpenPath={vi.fn()}
        onError={onError}
      />,
    );
    await waitFor(() => expect(linksConnections).toHaveBeenCalledTimes(1));
    await act(async () => responses[0]!.resolve(mixedConnections("requested")));
    act(() => {
      while (frames.pending) frames.runNext();
    });

    arcCalls.length = 0;
    view.rerender(
      <GraphView
        workspaceId="ws-surge"
        activePath={null}
        refreshKey="1"
        variant="page"
        onOpenPath={vi.fn()}
        onError={onError}
      />,
    );
    await waitFor(() => expect(linksConnections).toHaveBeenCalledTimes(2));
    await act(async () => responses[1]!.resolve(mixedConnections("approved")));
    act(() => {
      while (frames.pending) frames.runNext();
    });
    expect(arcCalls.some((args) => args[2] === 2.2)).toBe(false);

    view.rerender(
      <GraphView
        workspaceId="ws-surge"
        activePath={null}
        refreshKey="2"
        variant="page"
        onOpenPath={vi.fn()}
        onError={onError}
      />,
    );
    await waitFor(() => expect(linksConnections).toHaveBeenCalledTimes(3));
    await act(async () => responses[2]!.resolve(mixedConnections("requested")));
    act(() => {
      while (frames.pending) frames.runNext();
    });

    arcCalls.length = 0;
    act(() => localAppsListener?.({ workspaceId: "ws-surge" }));
    view.rerender(
      <GraphView
        workspaceId="ws-surge"
        activePath={null}
        refreshKey="3"
        variant="page"
        onOpenPath={vi.fn()}
        onError={onError}
      />,
    );
    await waitFor(() => expect(linksConnections).toHaveBeenCalledTimes(4));
    await act(async () => responses[3]!.resolve(mixedConnections("approved")));
    let steps = 0;
    act(() => {
      while (frames.pending && steps < 120) {
        frames.runNext();
        steps++;
      }
    });
    expect(frames.pending).toBe(0);
    expect(steps).toBeGreaterThan(40);
    expect(arcCalls.some((args) => args[2] === 2.2)).toBe(true);

    arcCalls.length = 0;
    view.rerender(
      <GraphView
        workspaceId="ws-surge"
        activePath={null}
        refreshKey="3"
        variant="page"
        onOpenPath={vi.fn()}
        onError={onError}
        chatMentionsAvailable
      />,
    );
    fireEvent.click(screen.getByTestId("graph-chat-mentions-toggle"));
    await waitFor(() => expect(screen.getByTestId("graph-canvas")).toBeTruthy());
    act(() => {
      while (frames.pending) frames.runNext();
    });
    expect(arcCalls.some((args) => args[2] === 2.2)).toBe(false);

    view.rerender(
      <GraphView
        workspaceId="ws-surge"
        activePath={null}
        refreshKey="4"
        variant="page"
        onOpenPath={vi.fn()}
        onError={onError}
      />,
    );
    await waitFor(() => expect(linksConnections).toHaveBeenCalledTimes(5));
    await act(async () => responses[4]!.resolve(mixedConnections("requested")));
    act(() => localAppsListener?.({ workspaceId: "ws-surge" }));
    view.rerender(
      <GraphView
        workspaceId="ws-surge"
        activePath={null}
        refreshKey="5"
        variant="page"
        onOpenPath={vi.fn()}
        onError={onError}
      />,
    );
    await waitFor(() => expect(linksConnections).toHaveBeenCalledTimes(6));
    await act(async () => responses[5]!.reject(new Error("connections failed")));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    arcCalls.length = 0;
    linksConnections.mockResolvedValueOnce(mixedConnections("approved"));
    view.rerender(
      <GraphView
        workspaceId="ws-surge"
        activePath={null}
        refreshKey="6"
        variant="page"
        onOpenPath={vi.fn()}
        onError={onError}
      />,
    );
    await waitFor(() => expect(linksConnections).toHaveBeenCalledTimes(7));
    act(() => {
      while (frames.pending) frames.runNext();
    });
    expect(arcCalls.some((args) => args[2] === 2.2)).toBe(false);
  });
});
