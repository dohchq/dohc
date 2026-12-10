import { afterEach, describe, expect, it, vi } from "vitest";
import { rewriteCollectionSchema } from "./schemaWrite";

const bridgeMock = vi.hoisted(() => ({
  readWorkspaceText: vi.fn(),
  writeWorkspaceText: vi.fn(),
}));
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

afterEach(() => {
  bridgeMock.readWorkspaceText.mockReset();
  bridgeMock.writeWorkspaceText.mockReset();
});

describe("rewriteCollectionSchema", () => {
  it("refuses a newer version without mutating or writing", async () => {
    bridgeMock.readWorkspaceText.mockResolvedValue({
      text: "version: 2\nname: Tasks\n",
      truncated: false,
      contentHash: "hash-1",
    });
    const mutate = vi.fn((schema) => schema);
    expect(
      await rewriteCollectionSchema({
        workspaceId: "ws-1",
        collectionPath: "projects/tasks",
        mutate,
      }),
    ).toEqual({
      status: "error",
      detail: "projects/tasks/collection.yaml uses a newer version. Update dohc to read this file.",
    });
    expect(mutate).not.toHaveBeenCalled();
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();
  });

  it("rejects a degraded parse without writing", async () => {
    bridgeMock.readWorkspaceText.mockResolvedValue({
      text: "fields:\n  Name:\n    type: text\nextra: unmodeled\n",
      truncated: false,
      contentHash: "hash-1",
    });

    const result = await rewriteCollectionSchema({
      workspaceId: "ws-1",
      collectionPath: "projects/tasks",
      mutate: (schema) => schema,
    });

    expect(result.status).toBe("error");
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();
  });

  it("reports a concurrent edit as a conflict", async () => {
    bridgeMock.readWorkspaceText.mockResolvedValue({
      text: "fields:\n  Name:\n    type: text\n",
      truncated: false,
      contentHash: "hash-1",
    });
    bridgeMock.writeWorkspaceText.mockResolvedValue({
      status: "conflict",
      currentContentHash: "hash-9",
    });

    const result = await rewriteCollectionSchema({
      workspaceId: "ws-1",
      collectionPath: "projects/tasks",
      mutate: (schema) => schema,
    });

    expect(result).toEqual({ status: "conflict" });
  });
});
