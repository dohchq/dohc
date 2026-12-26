// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "../../ipc/bridgeContract";

vi.hoisted(() => {
  class ObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  Object.assign(globalThis, {
    ResizeObserver: ObserverStub,
    IntersectionObserver: ObserverStub,
  });
});

const { CanvasShell } = await import("./CanvasShell");
const { PendingSendsProvider } = await import("../workbench/pendingSends");

const HOME: WorkspaceSummary = {
  workspaceId: "home",
  rootPath: "/tmp/home",
  kind: "personal",
  mode: "local-first",
};
type ActivityListener = (event: { workspaceId: string; chatChanged: true }) => void;
const STILL_HERE = "Your work is still here. Make a canvas to put it on.";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** A home with no canvas, such as one last used before dohc had canvases. */
async function openHome({ files = [] as string[], threadCount = 0, agents = false }) {
  const team = {
    id: "ch_team",
    name: "Fair team",
    kind: "channel",
    type: "both",
    createdAtMs: 1,
    threadCount,
  };
  const listChatChannels = vi.fn(async () => ({ channels: [{ ...team }], fileThreads: [] }));
  const listeners = new Set<ActivityListener>();
  const named: Record<string, unknown> = {
    platform: "win32",
    openWorkspace: async () => ({ workspace: HOME }),
    listChatChannels,
    listWorkspaceVersions: async () => ({ versions: [], activeVersionId: "main" }),
    listWorkspaceFiles: async () => ({
      files: files.map((path) => ({ path, kind: "file" })),
      folders: [],
      visibility: { status: "ready", rules: [] },
    }),
    onWorkspaceActivity: (listener: ActivityListener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  vi.stubGlobal(
    "dohcDesktop",
    new Proxy(named, {
      get(target, key) {
        if (typeof key !== "string" || key === "then") return undefined;
        if (key in target) return target[key];
        if (/^on[A-Z]/u.test(key)) return () => () => undefined;
        return () => new Promise(() => undefined);
      },
    }),
  );
  render(
    <PendingSendsProvider workspaceId={HOME.workspaceId}>
      <CanvasShell
        onSwitchWorkspace={vi.fn()}
        {...(agents && { activation: { id: 1, target: { to: "agents-settings" as const } } })}
        workspace={HOME}
        workspaces={[HOME]}
        settings={null}
        accountDeletion={{ attach: () => () => undefined, reviewing: () => false } as never}
        refreshWorkspaceRegistry={async () => [HOME]}
      />
    </PendingSendsProvider>,
  );
  await screen.findByRole("heading", { name: "No canvases here yet" });
  // The read behind the button, which also asks for chats about files.
  await waitFor(() =>
    expect(listChatChannels).toHaveBeenCalledWith({
      workspaceId: HOME.workspaceId,
      localOnly: true,
    }),
  );
  await act(async () => undefined);
  return {
    async firstChatArrives() {
      team.threadCount = 1;
      await act(async () => {
        for (const listener of listeners)
          listener({ workspaceId: HOME.workspaceId, chatChanged: true });
      });
    },
  };
}

it("says a home's work is still here, and opens its earlier chats, before the first canvas", async () => {
  await openHome({ files: ["notes/prices.md"], threadCount: 2 });
  expect(await screen.findByText(STILL_HERE)).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "Earlier chats" }));
  const earlier = await screen.findByRole("combobox", { name: "Earlier conversations" });
  await waitFor(() => expect(earlier.textContent).toContain("Fair team"));
});

it("opens an Agents notice even before the home has a canvas", async () => {
  await openHome({ agents: true });
  const dialog = await screen.findByRole("dialog", { name: "Agents" });
  expect(await screen.findByText("Loading agent settings…")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Agents" })).toBeNull());
});

it("offers no earlier work in a home that has none, until its first chat arrives", async () => {
  const home = await openHome({});
  expect(screen.queryByText(STILL_HERE)).toBeNull();
  expect(screen.queryByRole("button", { name: "Earlier chats" })).toBeNull();
  await home.firstChatArrives();
  expect(await screen.findByRole("button", { name: "Earlier chats" })).toBeTruthy();
});
