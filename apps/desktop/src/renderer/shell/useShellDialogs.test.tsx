// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useShellDialogs, type ShellDialogPayloads } from "./useShellDialogs";

afterEach(cleanup);

const EVERY: ShellDialogPayloads = {
  palette: true,
  quickOpen: true,
  newFile: true,
  newApp: "choose",
  personalApps: true,
  workspaceApps: true,
  quickCapture: true,
  collectionRecovery: true,
  collectionConnections: true,
  conflictReview: true,
  newGroup: true,
  newCollection: "",
  agentRunUndo: { agentRunId: "run", kind: "agent-run", agentName: null },
  proposalReview: "proposal",
  unsavedClose: { targets: [], paths: ["a.md"] },
  share: { kind: "version", versionId: "v1" },
  openShare: "blank",
  liveDocuments: { reveal: null },
  settings: { section: "cloud", focus: null, agent: null },
  cloud: { serverUrl: "", renew: false },
};

function renderDialogs() {
  const stopped = { current: false };
  const hook = renderHook(() => useShellDialogs(stopped));
  const openAll = () =>
    act(() => {
      for (const [kind, payload] of Object.entries(EVERY))
        hook.result.current.set(kind as keyof ShellDialogPayloads, payload as never);
    });
  return { hook, stopped, openAll };
}

describe("useShellDialogs", () => {
  it("opens Settings in place of Cloud and Live documents, and leaves the rest", () => {
    const { hook } = renderDialogs();
    act(() => {
      hook.result.current.set("quickCapture", true);
      hook.result.current.set("cloud", { serverUrl: "https://a.example", renew: true });
      hook.result.current.set("liveDocuments", { reveal: "a.md" });
    });
    act(() => hook.result.current.set("settings", { section: "agents", focus: null, agent: null }));
    expect(Object.keys(hook.result.current.shown).sort()).toEqual(["quickCapture", "settings"]);
  });

  it("drops the Settings scrim while Cloud or Live documents is above it", () => {
    const { hook } = renderDialogs();
    act(() => hook.result.current.set("settings", { section: "cloud", focus: null, agent: null }));
    expect(hook.result.current.settingsScrim).toBe(true);
    act(() => hook.result.current.set("cloud", { serverUrl: "", renew: false }));
    expect(hook.result.current.settingsScrim).toBe(false);
    act(() => hook.result.current.set("cloud", null));
    act(() => hook.result.current.set("liveDocuments", { reveal: null }));
    expect(hook.result.current.settingsScrim).toBe(false);
    act(() => hook.result.current.set("liveDocuments", null));
    expect(hook.result.current.settingsScrim).toBe(true);
  });

  it("keeps Settings, Cloud sign-in and Open a share on a stop, and opens no others while stopped", () => {
    const { hook, stopped, openAll } = renderDialogs();
    const survivors = ["cloud", "openShare", "settings"];
    // Settings closes Live documents as it opens; Cloud opens after it, on top.
    openAll();
    expect(Object.keys(hook.result.current.shown)).toHaveLength(Object.keys(EVERY).length - 1);
    stopped.current = true;
    act(() => hook.result.current.stop());
    expect(Object.keys(hook.result.current.shown).sort()).toEqual(survivors);

    act(() => hook.result.current.set("openShare", null));
    openAll();
    expect(Object.keys(hook.result.current.shown).sort()).toEqual(survivors);
    stopped.current = false;
    act(() => hook.result.current.set("quickCapture", true));
    expect(hook.result.current.shown.quickCapture).toBe(true);
  });

  it("gives an update the newest payload, and drops the payload on close", () => {
    const { hook } = renderDialogs();
    act(() => {
      hook.result.current.set("cloud", { serverUrl: "https://a.example", renew: true });
      hook.result.current.set("cloud", (current) => ({
        serverUrl: "https://b.example",
        renew: current?.renew ?? false,
      }));
    });
    expect(hook.result.current.shown.cloud).toEqual({
      serverUrl: "https://b.example",
      renew: true,
    });
    act(() => hook.result.current.set("cloud", null));
    act(() =>
      hook.result.current.set("cloud", (current) => current ?? { serverUrl: "", renew: false }),
    );
    expect(hook.result.current.shown.cloud).toEqual({ serverUrl: "", renew: false });
  });

  it("does not render for a write that changes nothing", () => {
    const { hook } = renderDialogs();
    act(() => hook.result.current.set("palette", true));
    const shown = hook.result.current.shown;
    act(() => {
      hook.result.current.set("palette", true);
      hook.result.current.set("newFile", null);
    });
    expect(hook.result.current.shown).toBe(shown);
  });
});
