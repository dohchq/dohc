// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
const STILL_HERE = "Your files, lists and apps are still here. Make a canvas to put them on.";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** A home with no canvas, such as one last used before dohc had canvases. */
async function openHome({ files = [] as string[], threadCount = 0 }) {
  const team = {
    id: "ch_team",
    name: "Fair team",
    kind: "channel",
    type: "both",
    createdAtMs: 1,
    threadCount,
  };
  const listChatChannels = vi.fn(async () => ({ channels: [team], fileThreads: [] }));
  const named: Record<string, unknown> = {
    platform: "win32",
    openWorkspace: async () => ({ workspace: HOME }),
    listChatChannels,
    listWorkspaceFiles: async () => ({
      files: files.map((path) => ({ path, kind: "file" })),
      folders: [],
      visibility: { status: "ready", rules: [] },
    }),
    listChatUnread: async () => ({
      chats: [{ channelId: team.id, kind: "channel", unreadCount: 0, title: team.name }],
    }),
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
        workspace={HOME}
        workspaces={[HOME]}
        settings={null}
        accountDeletion={{ attach: () => () => undefined, reviewing: () => false } as never}
        refreshWorkspaceRegistry={async () => [HOME]}
      />
    </PendingSendsProvider>,
  );
  await screen.findByRole("heading", { name: "No canvases here yet" });
  return { listChatChannels };
}

it("says a home's work is still here, and opens its earlier chats, before the first canvas", async () => {
  await openHome({ files: ["notes/prices.md"], threadCount: 2 });
  expect(await screen.findByText(STILL_HERE)).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "Earlier chats" }));
  const earlier = await screen.findByRole("combobox", { name: "Earlier conversations" });
  await waitFor(() => expect(earlier.textContent).toContain("Fair team"));
});

it("offers no earlier work in a home that has none", async () => {
  const { listChatChannels } = await openHome({});
  await waitFor(() => expect(listChatChannels.mock.calls.length).toBeGreaterThan(1));
  expect(screen.queryByText(STILL_HERE)).toBeNull();
  expect(screen.queryByRole("button", { name: "Earlier chats" })).toBeNull();
});
