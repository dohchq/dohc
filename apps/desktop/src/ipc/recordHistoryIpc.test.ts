import { describe, expect, it } from "vitest";
import { workspaceHistoryPersonIsNamed } from "./recordHistoryIpc";

describe("who History names", () => {
  it("names other people but never the owner while syncing", () => {
    const workspace = {
      remote: { serverUrl: "https://sync.example", ownerUserId: "owner" },
    } as never;
    expect(workspaceHistoryPersonIsNamed("ana", workspace, "local:here")).toBe(true);
    expect(workspaceHistoryPersonIsNamed("owner", workspace, "local:here")).toBe(false);
    expect(workspaceHistoryPersonIsNamed("local:other", workspace, "local:here")).toBe(false);
  });
});
