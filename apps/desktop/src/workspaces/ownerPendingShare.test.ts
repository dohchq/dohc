import { describe, expect, it, vi } from "vitest";
import { listOwnerPendingSharePaths } from "./ownerPendingShare";

const draft = (
  objectId: string,
  currentPath: string,
  state: "active" | "quarantined" | null = "active",
  mainVersionId = "main",
) => ({
  binding: {
    workspaceId: "workspace",
    mainVersionId,
    objectId,
    lineageClaimId: "a".repeat(64),
    currentPath,
    selectorPaths: [currentPath],
    restoreFenceGeneration: 0,
  },
  relayDatabaseNamespace: "relay",
  revision: 1,
  acceptedCursor: 0,
  nativeHeadSequence: 1,
  nativeUnsettled: true,
  outboxId: `outbox-${objectId}`,
  pendingBytes: 10,
  state,
});
const cursor = (objectId: string) => ({
  mainVersionId: "main",
  objectId,
  lineageClaimId: "a".repeat(64),
});

describe("listOwnerPendingSharePaths", () => {
  it("lists pending drafts on every page, leaving out frozen drafts and other versions", async () => {
    const pages = [
      [draft("b", "b.md"), draft("frozen", "frozen.md", "quarantined")],
      [draft("a", "notes/a.md"), draft("fork", "fork.md", "active", "fork")],
    ];
    const ownerYDocListDrafts = vi.fn(
      async (_request: unknown, input: { after: unknown; pendingOnly?: boolean }) => {
        const index = input.after === null ? 0 : 1;
        return { drafts: pages[index]!, next: index === 0 ? cursor("frozen") : null };
      },
    );
    expect(
      await listOwnerPendingSharePaths({ ownerYDocListDrafts } as never, "handle", "main"),
    ).toEqual(["b.md", "notes/a.md"]);
    expect(ownerYDocListDrafts.mock.calls.map((call) => call[1])).toEqual([
      { after: null, limit: 64, pendingOnly: true },
      { after: cursor("frozen"), limit: 64, pendingOnly: true },
    ]);
  });
});
