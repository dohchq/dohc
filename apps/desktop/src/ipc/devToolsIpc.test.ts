import { describe, expect, it, vi } from "vitest";
import {
  devToolsEnabled,
  devToolsGranted,
  devToolsPreloadArguments,
  registerDevToolsIpcHandlers,
} from "./devToolsIpc";

function harness(enabled: boolean) {
  type Event = { trusted: boolean };
  const handlers = new Map<string, (event: Event, payload: unknown) => unknown>();
  const forgetWorkspace = vi.fn(async (_workspaceId: string) => undefined);
  const showItemInFolder = vi.fn();
  registerDevToolsIpcHandlers<Event>({
    enabled,
    registerHandler: (channel, handler) => handlers.set(channel, handler),
    assertTrustedSender: (event) => {
      if (!event.trusted) throw new Error("untrusted");
    },
    listWorkspaces: () => [
      { workspaceId: "a", rootPath: "/w/a" },
      { workspaceId: "b", rootPath: "/w/b" },
    ],
    forgetWorkspace,
    stateDir: () => "/state",
    showItemInFolder,
  });
  const invoke = (channel: string, payload?: unknown, trusted = true) =>
    handlers.get(channel)!({ trusted }, payload);
  return { handlers, invoke, forgetWorkspace, showItemInFolder };
}

describe("dev tools ipc", () => {
  it("is double-gated on the env flag and an unpackaged build", () => {
    expect(devToolsEnabled({ DOHC_DEV_TOOLS: "1" }, { isPackaged: false })).toBe(true);
    expect(devToolsEnabled({ DOHC_DEV_TOOLS: "1" }, { isPackaged: true })).toBe(false);
    expect(devToolsEnabled({}, { isPackaged: false })).toBe(false);
  });

  it("hands the preload main's decision, never the env var", () => {
    const packaged = devToolsEnabled({ DOHC_DEV_TOOLS: "1" }, { isPackaged: true });
    expect(devToolsGranted(devToolsPreloadArguments(packaged))).toBe(false);
    const unpackaged = devToolsEnabled({ DOHC_DEV_TOOLS: "1" }, { isPackaged: false });
    expect(devToolsGranted(["electron", ...devToolsPreloadArguments(unpackaged)])).toBe(true);
    expect(devToolsGranted(["electron", "--other"])).toBe(false);
  });

  it("refuses untrusted senders on every channel", async () => {
    const h = harness(true);
    for (const channel of h.handlers.keys()) {
      await expect(async () => h.invoke(channel, { target: "state-dir" }, false)).rejects.toThrow(
        "untrusted",
      );
    }
  });
});
