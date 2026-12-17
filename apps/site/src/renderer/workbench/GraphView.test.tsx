// @vitest-environment jsdom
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
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatFileMentionRecord } from "../../../../desktop/src/ipc/bridgeContract";
import { SHARE_OMITTED_CONNECTIONS, type LinksEdgesResult } from "@dohc/workspace-contracts/links";
import { WorkspaceSessionProvider } from "../../../../desktop/src/renderer/workspace/workspaceSession";
import { GraphView } from "./GraphView";
import {
  collectionTabPath,
  siteTabPath,
} from "../../../../desktop/src/renderer/workbench/workbenchState";
import { deferred } from "../../../../desktop/src/testing/deferred";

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
      expect(rowPaths()).toEqual(["app:board", "Tasks/one.md", "collection:Tasks"]),
    );
    expect(screen.getByTestId("graph-local-badge")).toBeTruthy();
    fireEvent.click(screen.getByText("Board"));
    expect(onOpenPath).toHaveBeenCalledWith(siteTabPath("board"));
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

  it("explores a result's links without losing its search", async () => {
    stubPages(["alpha.md", "beta.md", "gamma.md"], [["alpha.md", "beta.md"]]);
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
    const search = await screen.findByTestId("graph-search");
    fireEvent.change(search, { target: { value: "alpha" } });
    await waitFor(() => expect(screen.getByTestId("graph-canvas").dataset.nodeCount).toBe("1"));
    fireEvent.click(screen.getByRole("button", { name: "Focus on alpha" }));
    await waitFor(() => expect(screen.getByTestId("graph-canvas").dataset.nodeCount).toBe("2"));
    expect(onOpenPath).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Exit focus" }));
    await waitFor(() => expect(screen.getByTestId("graph-canvas").dataset.nodeCount).toBe("1"));
    expect((screen.getByTestId("graph-search") as HTMLInputElement).value).toBe("alpha");
  });

  it("keeps search working when a filter hides the focus after a failed refresh", async () => {
    const files = [page("alpha.md"), page("image.png")].flatMap((p) => p.files);
    const linksEdges = vi
      .fn()
      .mockResolvedValueOnce({ ...page(""), files })
      .mockRejectedValue(new Error("offline"));
    stubDesktop({ linksEdges });
    render(
      <GraphView
        workspaceId="retained"
        activePath={null}
        refreshKey="0"
        variant="page"
        onOpenPath={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByLabelText("Focus on alpha"));
    fireEvent.click(screen.getByLabelText("Refresh graph"));
    await screen.findByTestId("graph-retry");
    fireEvent.click(screen.getByLabelText("Graph settings"));
    fireEvent.click(screen.getByLabelText("Show page nodes"));
    fireEvent.change(screen.getByTestId("graph-search"), { target: { value: "zzz" } });
    await waitFor(() => expect(screen.getByTestId("graph-canvas").dataset.nodeCount).toBe("0"));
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
    expect(await screen.findAllByText("b")).toBeTruthy();
    await act(async () => late.resolve(page("late.md")));
    expect(screen.queryByText("late.md")).toBeNull();
    linksEdges.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByLabelText("Refresh graph"));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(screen.getAllByText("b")).toBeTruthy();
    linksEdges.mockResolvedValue(page("recovered.md"));
    act(() => onError.mock.calls[0]![2]());
    expect(await screen.findAllByText("recovered")).toBeTruthy();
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
    expect(await screen.findAllByText("a")).toBeTruthy();
    fireEvent.click(screen.getByTestId("graph-chat-mentions-toggle"));
    await waitFor(() => expect(chatFileMentionsPage).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("graph-chat-mentions-toggle"));
    await act(async () => chat.reject(new Error("chat offline")));
    expect(onError).not.toHaveBeenCalled();
    expect(screen.getAllByText("a")).toBeTruthy();
    chatFileMentionsPage.mockRejectedValue(new Error("chat offline"));
    fireEvent.click(screen.getByTestId("graph-chat-mentions-toggle"));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(screen.getAllByText("a")).toBeTruthy();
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
