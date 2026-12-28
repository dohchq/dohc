import { describe, expect, it } from "vitest";
import { VersionedLiveAdapter } from "../versioned/versionedLiveAdapter";
import { VersionedLoopbackEngine } from "../testing/versionedLoopbackEngine";

function fixture() {
  const engine = new VersionedLoopbackEngine();
  engine.seedTextFile({
    workspace: "ws",
    path: " notes/a.md ",
    text: "large body",
    objectId: "text",
  });
  engine.seedBinaryFile({ workspace: "ws", path: "photo.png", bytes: [1, 2], objectId: "binary" });
  return {
    adapter: new VersionedLiveAdapter(
      { close() {}, sendRequest: (request) => engine.sendRequest(request) },
      "ws",
      { workspaceId: "ws" },
    ),
  };
}

describe("files.resolve", () => {
  it("selects the active version, pins explicit versions, and enforces request bounds", async () => {
    const { adapter } = fixture();
    const draft = await adapter.createNamedVersion({
      workspaceId: "ws",
      fromVersionId: "main",
      name: "Draft",
    });
    await adapter.setActiveVersion({ workspaceId: "ws", versionId: draft.id });
    expect((await adapter.resolveFiles({ workspaceId: "ws", targets: [] })).versionId).toBe(
      draft.id,
    );
    expect(
      (await adapter.resolveFiles({ workspaceId: "ws", versionId: "main", targets: [] })).versionId,
    ).toBe("main");
    await expect(adapter.resolveFiles({ workspaceId: "foreign", targets: [] })).rejects.toThrow();
    await expect(
      adapter.resolveFiles({ workspaceId: "ws", targets: [], signal: AbortSignal.abort() }),
    ).rejects.toThrow();
  });
});
