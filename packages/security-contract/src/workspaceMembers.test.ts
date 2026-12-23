import { describe, expect, it } from "vitest";
import { parseBrowserWorkspaceList } from "./workspaceMembers";

describe("parseBrowserWorkspaceList", () => {
  it("reads the owned workspaces and ignores an empty joined list from an older relay", () => {
    const owned = [{ workspaceId: "home", name: "Home" }];
    expect(parseBrowserWorkspaceList({ ok: true, owned, joined: [] })).toEqual({ ok: true, owned });
    expect(parseBrowserWorkspaceList({ ok: true, owned: [{ workspaceId: "home" }] })).toBeNull();
    expect(parseBrowserWorkspaceList({ ok: false, owned })).toBeNull();
  });
});
