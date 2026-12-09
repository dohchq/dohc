// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceLastSeenCursor } from "@dohc/workspace-contracts/last-seen";
import type { EngineMomentRecord } from "../ipc/bridgeContract";
import { timelinePage } from "../testing/historyPageFixture";
import {
  WORKSPACE,
  makeBridge,
  renderShell,
  storedStateWithTabs,
} from "./DesktopWorkspaceShell.testHarness";
import { HOME_TAB_PATH } from "./workbench/workbenchState";

function moment(overrides: Partial<EngineMomentRecord> = {}): EngineMomentRecord {
  return {
    id: "m-1",
    versionId: "main",
    path: "notes/roadmap.md",
    recordedAtMs: 5_000,
    operation: "write",
    origin: "api",
    agentAuthorName: "Claude",
    authors: [{ kind: "agent", agentId: "claude", agentName: "Claude" }],
    authorPresentations: [{ group: "agent", hue: "teal", self: false, agentId: "claude" }],
    momentOrder: 1,
    ...overrides,
  };
}

describe("Home Since you last looked feed", () => {
  it("shows unseen agent and collaborator edits, clears one on click, and clears all on Mark all seen", async () => {
    let storedCursor: WorkspaceLastSeenCursor = {
      version: 1,
      workspaceSeenAtMs: 2_000,
      objects: {},
    };
    const listeners = new Set<(event: { workspaceId: string }) => void>();
    const cloudListeners = new Set<
      (event: { sessionKey: string | null; phase: "changing" | "ready" }) => void
    >();
    const bridge = makeBridge(Promise.resolve(storedStateWithTabs([HOME_TAB_PATH], HOME_TAB_PATH)));
    bridge.onCloudSessionChanged = vi.fn((listener) => {
      cloudListeners.add(listener);
      return () => {
        cloudListeners.delete(listener);
      };
    });
    bridge.listWorkspaceFiles = vi.fn(async () => ({
      visibility: { status: "ready" as const, rules: [] },
      files: [
        { path: "notes/roadmap.md", kind: "file" as const },
        { path: "notes/launch.md", kind: "file" as const },
        { path: "notes/mine.md", kind: "file" as const },
      ],
      folders: ["notes"],
    }));
    bridge.getLastSeen = vi.fn(async () => ({ cursor: storedCursor, actorUserId: "user-ice" }));
    bridge.markLastSeen = vi.fn(async ({ scope }) => {
      storedCursor =
        scope.kind === "workspace"
          ? { version: 1, workspaceSeenAtMs: scope.atMs, objects: {} }
          : {
              version: 1,
              workspaceSeenAtMs: storedCursor.workspaceSeenAtMs,
              objects: { ...storedCursor.objects, [scope.key]: scope.atMs },
            };
      return { cursor: storedCursor };
    });
    bridge.onLastSeenChanged = vi.fn((listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    });
    bridge.listHistory = vi.fn(async () =>
      timelinePage([
        {
          kind: "file",
          moment: moment({ id: "m-agent", path: "notes/roadmap.md", recordedAtMs: 5_000 }),
        },
        {
          kind: "file",
          moment: moment({
            id: "m-collab",
            path: "notes/launch.md",
            recordedAtMs: 4_000,
            origin: "sync",
            agentAuthorName: undefined,
            namedAuthor: { userId: "user-sam", label: "Sam" },
            authors: [
              { kind: "named", userId: "user-sam", grantId: "grant-1", grantGeneration: 1 },
            ],
            authorPresentations: [{ group: "person", hue: "amber", self: false }],
          }),
        },
        {
          kind: "file",
          moment: moment({
            id: "m-member-self",
            path: "notes/member-self.md",
            recordedAtMs: 5_500,
            origin: "sync",
            agentAuthorName: undefined,
            namedAuthor: { userId: "user-ice", label: "Ice" },
            authors: [
              { kind: "named", userId: "user-ice", grantId: "grant-self", grantGeneration: 1 },
            ],
            authorPresentations: [{ group: "person", hue: "blue", self: false }],
          }),
        },
        {
          kind: "file",
          moment: moment({
            id: "m-own",
            path: "notes/mine.md",
            recordedAtMs: 6_000,
            origin: "local-file",
            agentAuthorName: undefined,
            personAuthorName: "Ice",
            authors: [{ kind: "human", humanId: "user-ice" }],
            authorPresentations: [{ group: "person", hue: "blue", self: true }],
          }),
        },
      ]),
    );

    renderShell(bridge);

    const section = await screen.findByTestId("start-changes");
    expect(within(section).getByText("roadmap")).toBeTruthy();
    expect(within(section).getByText("launch")).toBeTruthy();
    expect(within(section).queryByText("mine")).toBeNull();
    expect(within(section).queryByText("member-self")).toBeNull();

    // Clicking roadmap opens it and marks only roadmap seen.
    fireEvent.click(within(section).getByRole("button", { name: /roadmap/i }));
    await waitFor(() => {
      expect(bridge.markLastSeen).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: WORKSPACE.workspaceId,
          scope: expect.objectContaining({ kind: "object", key: "file:notes/roadmap.md" }),
        }),
      );
    });

    // Switch back to Home tab: roadmap is gone, launch remains.
    fireEvent.pointerDown(screen.getByRole("tab", { name: /Home/i }), { button: 0 });
    await waitFor(() => {
      const updated = screen.getByTestId("start-changes");
      expect(within(updated).queryByText("roadmap")).toBeNull();
      expect(within(updated).getByText("launch")).toBeTruthy();
    });

    // Mark all seen clears the remaining item immediately.
    fireEvent.click(screen.getByTestId("home-mark-all-seen"));
    await waitFor(() => {
      expect(screen.queryByTestId("start-changes")).toBeNull();
    });
    expect(bridge.markLastSeen).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workspaceId: WORKSPACE.workspaceId,
        scope: expect.objectContaining({ kind: "workspace" }),
      }),
    );

    // An event from another workspace is ignored; an event for this workspace refreshes without calling refresh:true.
    const callsBefore = bridge.getLastSeen.mock.calls.length;
    await act(async () => {
      for (const listener of listeners) listener({ workspaceId: "other-workspace" });
    });
    expect(bridge.getLastSeen).toHaveBeenCalledTimes(callsBefore);

    await act(async () => {
      for (const listener of listeners) listener({ workspaceId: WORKSPACE.workspaceId });
    });
    await waitFor(() => {
      expect(bridge.getLastSeen).toHaveBeenLastCalledWith({
        workspaceId: WORKSPACE.workspaceId,
        refresh: false,
      });
    });

    // Cloud session transitions pause getLastSeen during "changing" and re-read on "ready".
    const beforeAuthTransition = bridge.getLastSeen.mock.calls.length;
    await act(async () => {
      for (const listener of cloudListeners)
        listener({ sessionKey: "next-account", phase: "changing" });
    });
    expect(bridge.getLastSeen).toHaveBeenCalledTimes(beforeAuthTransition);
    await act(async () => {
      for (const listener of cloudListeners)
        listener({ sessionKey: "next-account", phase: "ready" });
    });
    await waitFor(() => {
      expect(bridge.getLastSeen.mock.calls.length).toBeGreaterThan(beforeAuthTransition);
    });
  });

  it("surfaces failed and policy-unreadable Home history reads with Try again and clears on recovery", async () => {
    const bridge = makeBridge(Promise.resolve(storedStateWithTabs([HOME_TAB_PATH], HOME_TAB_PATH)));
    bridge.listWorkspaceFiles = vi.fn(async () => ({
      visibility: { status: "ready" as const, rules: [] },
      files: [{ path: "notes/roadmap.md", kind: "file" as const }],
      folders: ["notes"],
    }));
    bridge.getLastSeen = vi.fn(async () => ({
      cursor: { version: 1, workspaceSeenAtMs: 2_000, objects: {} },
      actorUserId: "user-ice",
    }));

    let phase: "reject" | "policy" | "ready" = "reject";
    bridge.listHistory = vi.fn(async (payload) => {
      // Only fail once Home's own read runs (or let mount's history check succeed first)
      // so we exercise Home's own error surfacing cleanly.
      if (phase === "reject") throw new Error("engine offline");
      if (phase === "policy") {
        return {
          status: "policy-unreadable" as const,
          unreadable: [".dohc/visibility.toml" as const],
          policyErrors: ["visibility.toml: TOML parse error"],
        };
      }
      expect(payload.workspaceId).toBe(WORKSPACE.workspaceId);
      return timelinePage([
        {
          kind: "file",
          moment: moment({ id: "m-recovered", path: "notes/roadmap.md", recordedAtMs: 5_000 }),
        },
      ]);
    });

    renderShell(bridge);

    const homeErrorToast = await waitFor(() => {
      const match = screen
        .queryAllByTestId("workspace-shell-error")
        .find((el) =>
          el.textContent?.includes("dohc could not load changes since you last looked."),
        );
      expect(match).toBeTruthy();
      return match!;
    });

    // Retry lands on policy-unreadable: surfaces unreadable rules message and Open action.
    phase = "policy";
    fireEvent.click(within(homeErrorToast).getByTestId("workspace-shell-error-retry"));
    const policyToast = await waitFor(() => {
      const match = screen
        .queryAllByTestId("workspace-shell-error")
        .find((el) => el.textContent?.includes(".dohc/visibility.toml"));
      expect(match).toBeTruthy();
      expect(within(match!).getByRole("button", { name: "Open visibility.toml" })).toBeTruthy();
      return match!;
    });

    // Retry recovers: clears the Home notice and renders the Home changes feed.
    phase = "ready";
    fireEvent.click(within(policyToast).getByTestId("workspace-shell-error-retry"));
    const section = await screen.findByTestId("start-changes");
    expect(within(section).getByText("roadmap")).toBeTruthy();
    await waitFor(() => {
      const remaining = screen
        .queryAllByTestId("workspace-shell-error")
        .filter(
          (el) =>
            el.textContent?.includes(".dohc/visibility.toml") ||
            el.textContent?.includes("dohc could not load changes since you last looked."),
        );
      expect(remaining).toHaveLength(0);
    });
  });
});
