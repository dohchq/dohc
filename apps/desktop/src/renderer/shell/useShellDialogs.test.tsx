// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useShellDialogs, type ShellDialogPayloads } from "./useShellDialogs";

afterEach(cleanup);

const EVERY: ShellDialogPayloads = {
  conflictReview: true,
  proposalReview: "proposal",
  share: { kind: "version", versionId: "v1" },
  openShare: "blank",
  settings: { section: "cloud" },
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
  it("opens Settings in place of Cloud, and leaves the rest", () => {
    const { hook } = renderDialogs();
    act(() => {
      hook.result.current.set("conflictReview", true);
      hook.result.current.set("cloud", { serverUrl: "https://a.example", renew: true });
    });
    act(() => hook.result.current.set("settings", { section: "cloud" }));
    expect(Object.keys(hook.result.current.shown).sort()).toEqual(["conflictReview", "settings"]);
  });

  it("keeps Settings, Cloud sign-in and Open a share on a stop, and opens no others while stopped", () => {
    const { hook, stopped, openAll } = renderDialogs();
    const survivors = ["cloud", "openShare", "settings"];
    openAll();
    expect(Object.keys(hook.result.current.shown)).toHaveLength(Object.keys(EVERY).length);
    stopped.current = true;
    act(() => hook.result.current.stop());
    expect(Object.keys(hook.result.current.shown).sort()).toEqual(survivors);

    act(() => hook.result.current.set("openShare", null));
    openAll();
    expect(Object.keys(hook.result.current.shown).sort()).toEqual(survivors);
    stopped.current = false;
    act(() => hook.result.current.set("conflictReview", true));
    expect(hook.result.current.shown.conflictReview).toBe(true);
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
    act(() => hook.result.current.set("conflictReview", true));
    const shown = hook.result.current.shown;
    act(() => {
      hook.result.current.set("conflictReview", true);
      hook.result.current.set("proposalReview", null);
    });
    expect(hook.result.current.shown).toBe(shown);
  });
});
