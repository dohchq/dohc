import { describe, expect, it, vi } from "vitest";
import { broadcastWorkspaceActivity } from "../ipc/workspaceActivityBroadcast";
import { CHANNELS } from "../ipc/channels";
import { mountStoreWorkspaceIdFor } from "./shareMounts";
import { resolveActivityScope } from "./workspaceActivityScope";

const shareId = "team-a--";
const mount = { shareId, label: "Team" };
const scope = {
  workspaceId: mountStoreWorkspaceIdFor("home", shareId),
  paths: ["note.md"],
  pathSetChanged: false,
  chatChanged: true,
  summaryChanged: true,
} as const;

describe("resolveActivityScope", () => {
  it("routes paths only to the first matching host, even when another home mounts the same share", () => {
    const home = { workspaceId: "home", shareMounts: [null, {}, mount] };
    const resolved = resolveActivityScope(scope, () => [
      { ...home, workspaceId: "other" },
      home,
      { ...home, shareMounts: [{ shareId, label: "Later" }] },
    ]);
    const local = { id: 1, send: vi.fn() };
    const other = { id: 2, send: vi.fn() };
    broadcastWorkspaceActivity({
      scope: resolved,
      windows: [{ webContents: local }, { webContents: other }],
      activeWorkspaceIdOf: (id) => (id === 1 ? "home" : "other"),
    });
    expect(local.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.workspaceActivity, {
      ...scope,
      workspaceId: "home",
      paths: ["shared-with-me/Team/note.md"],
    });
    expect(other.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.workspaceActivity, {
      workspaceId: "home",
      summaryChanged: true,
    });
  });

  it("checks current labels and rejects ambiguous or damaged records on every event", () => {
    const home: { workspaceId: string; shareMounts: unknown } = {
      workspaceId: "home",
      shareMounts: [mount],
    };
    const resolve = () => resolveActivityScope(scope, () => [home]);
    expect(resolve()?.paths).toEqual(["shared-with-me/Team/note.md"]);
    home.shareMounts = [{ shareId, label: "Renamed" }];
    expect(resolve()?.paths).toEqual(["shared-with-me/Renamed/note.md"]);
    for (const rows of [
      [],
      "broken",
      [mount, { shareId }],
      [{ shareId }, mount],
      [{ label: "TEAM" }, mount],
      [{ shareId, label: "" }],
      [{ shareId, label: "../bad" }],
    ]) {
      home.shareMounts = rows;
      expect(resolve()).toBe(scope);
    }
  });

  it("passes through local, incomplete and wrong-host IDs without projecting their paths", () => {
    const list = () => [
      { workspaceId: "home", shareMounts: [mount, { shareId: "", label: "Empty" }] },
    ];
    for (const workspaceId of [
      "",
      "home",
      "share-mount-",
      mountStoreWorkspaceIdFor("home", ""),
      mountStoreWorkspaceIdFor("other", shareId),
    ]) {
      const event = { ...scope, workspaceId };
      expect(resolveActivityScope(event, list)).toBe(event);
    }
  });

  it("skips mount validation when no share ID can match", () => {
    const readLabel = vi.fn(() => "Team");
    const row = {
      shareId,
      get label() {
        return readLabel();
      },
    };
    const list = () => [{ workspaceId: "home", shareMounts: [row] }];
    resolveActivityScope({ workspaceId: "home" }, list);
    resolveActivityScope({ workspaceId: mountStoreWorkspaceIdFor("home", "absent") }, list);
    expect(readLabel).not.toHaveBeenCalled();
  });

  it("keeps global activity independent of the registry and propagates scoped read errors", () => {
    const unavailable = () => {
      throw new Error("registry unavailable");
    };
    expect(resolveActivityScope(undefined, unavailable)).toBeUndefined();
    expect(() => resolveActivityScope({ workspaceId: "home" }, unavailable)).toThrow(
      "registry unavailable",
    );
    const damaged = { workspaceId: null as unknown as string, shareMounts: [null, mount] };
    expect(() => resolveActivityScope({ workspaceId: "home" }, () => [damaged])).toThrow(TypeError);
  });
});
