import { describe, expect, it, vi } from "vitest";
import { ShareUnavailableError } from "@dohc/workspace-contracts/relay";
import { createReceivedShareRecord, type LiveShareGrant } from "./receivedShareRecordCreation";
import type {
  ShareViewFiles,
  ShareViewFilesTarget,
  ResolvedShareViewFilesTarget,
} from "./shareViewFiles";
import type { WorkspaceOperationLease } from "./workspaceAssets";

const selector = { paths: ["trip"], versionId: null, access: "edit" as const };
const id = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa";
function fixture() {
  const texts = new Map([["trip/Tasks/collection.yaml", "name: Tasks\nfields: {}\n"]]);
  const target: ShareViewFilesTarget = { kind: "standalone", workspaceId: "recipient" };
  const resolved: ResolvedShareViewFilesTarget = {
    ...target,
    storeWorkspaceId: "recipient",
    rootPath: "C:/draft",
    schedulingRootPath: "C:/draft",
    shareId: "share",
    recipientUserId: "me",
    granterEmail: "owner@test",
    grantedSelector: selector,
    ended: false,
  };
  const read: ShareViewFiles["read"] = vi.fn(async (_target, input) => {
    const text = texts.get(input.path);
    if (text === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return { kind: "text" as const, text, truncated: false as const, contentHash: "a".repeat(64) };
  });
  const change: ShareViewFiles["change"] = vi.fn(async (_lease, _target, input) => {
    if (input.kind !== "create") throw new Error("Expected create");
    texts.set(input.path, input.initialText);
    return {
      status: "committed" as const,
      kind: "create" as const,
      value: input.path,
      projection: "current" as const,
    };
  });
  return {
    texts,
    host: {
      target,
      resolved,
      collectionPath: "trip/Tasks",
      files: { read, change },
      checkAuthority: vi.fn<() => Promise<LiveShareGrant | null>>(async () => ({ selector })),
      assertCurrent: vi.fn(),
      recordStatus: vi.fn(
        async (
          _path: string,
        ): Promise<{
          state: "pending" | "accepted" | "refused";
          originalRecordId?: string;
        } | null> => null,
      ),
      withLease: <T>(work: (lease: WorkspaceOperationLease) => Promise<T>) =>
        work({} as WorkspaceOperationLease),
      shareViewEdited: vi.fn(),
    },
  };
}
const input = { workspaceId: "recipient", collectionPath: "trip/Tasks", name: "One", recordId: id };

describe("received-share record drafts", () => {
  it("journals a valid identity and never needs capture, disk writes, or a local author", async () => {
    const f = fixture();
    expect(await createReceivedShareRecord(input, f.host)).toEqual({
      path: "trip/Tasks/One.md",
      recordId: id,
      delivery: "pending",
    });
    expect(f.host.files.change).toHaveBeenCalledWith({}, f.host.target, {
      kind: "create",
      path: "trip/Tasks/One.md",
      initialText: `---\nid: ${id}\n---\n`,
    });
    expect(f.host.shareViewEdited).toHaveBeenCalledOnce();
  });

  // A joined workspace's grant is the whole workspace, with no paths.
  it("creates a record in a joined workspace at Edit, and not below it", async () => {
    const membership = { paths: [], versionId: null, wholeWorkspace: true as const };
    const f = fixture();
    f.host.resolved.grantedSelector = { ...membership, access: "edit" };
    f.host.checkAuthority.mockResolvedValue({ selector: { ...membership, access: "edit" } });
    expect(await createReceivedShareRecord(input, f.host)).toEqual({
      path: "trip/Tasks/One.md",
      recordId: id,
      delivery: "pending",
    });
    const below = fixture();
    below.host.resolved.grantedSelector = { ...membership, access: "comment" };
    await expect(createReceivedShareRecord(input, below.host)).rejects.toThrow(
      "This Collection does not have Edit access.",
    );
    expect(below.host.files.change).not.toHaveBeenCalled();
    // The relay lowered the member to View after the copy stored Edit.
    const lowered = fixture();
    lowered.host.resolved.grantedSelector = { ...membership, access: "edit" };
    lowered.host.checkAuthority.mockResolvedValue({ selector: { ...membership, access: "view" } });
    await expect(createReceivedShareRecord(input, lowered.host)).rejects.toThrow(
      "This Collection does not have Edit access.",
    );
    expect(lowered.host.files.change).not.toHaveBeenCalled();
  });

  // The stored reach is the relay's answer at the last pull. The relay's
  // reach now decides: it can lower the member below it, or a folder rule
  // can keep a View member at Edit.
  it("judges the live grant with the relay's reach now, not the stored one", async () => {
    const membership = { paths: [], versionId: null, wholeWorkspace: true as const };
    const rootEdit = {
      signature: "r1",
      visibilitySignature: "v1",
      rootLevel: "edit" as const,
      groupDefault: "edit" as const,
      groups: [],
      folders: [],
    };
    const lowered = fixture();
    Object.assign(lowered.host.resolved, {
      grantedSelector: { ...membership, access: "edit" },
      reach: rootEdit,
    });
    lowered.host.checkAuthority.mockResolvedValue({
      selector: { ...membership, access: "view" },
      reach: {
        signature: "r2",
        visibilitySignature: "v1",
        rootLevel: "view",
        groupDefault: "view",
        groups: [],
        folders: [],
      },
    });
    await expect(createReceivedShareRecord(input, lowered.host)).rejects.toThrow(
      "This Collection does not have Edit access.",
    );
    expect(lowered.host.files.change).not.toHaveBeenCalled();
    // The relay lowered the member, but a rule still gives them Edit in trip.
    const ruled = fixture();
    Object.assign(ruled.host.resolved, {
      grantedSelector: { ...membership, access: "edit" },
      reach: rootEdit,
    });
    ruled.host.checkAuthority.mockResolvedValue({
      selector: { ...membership, access: "view" },
      reach: {
        signature: "r2",
        visibilitySignature: "v1",
        rootLevel: "view",
        groupDefault: "view",
        groups: [],
        folders: [{ path: "trip", level: "edit" }],
      },
    });
    expect(await createReceivedShareRecord(input, ruled.host)).toMatchObject({
      path: "trip/Tasks/One.md",
    });
  });

  it("keeps an offline draft and retries the same journaled file after reopening", async () => {
    const f = fixture();
    f.host.checkAuthority = vi.fn(async () => null) as typeof f.host.checkAuthority;
    await createReceivedShareRecord(input, f.host);
    const reopened = { ...f.host, shareViewEdited: vi.fn() };
    expect(await createReceivedShareRecord(input, reopened)).toMatchObject({
      recordId: id,
      delivery: "pending",
    });
    expect(f.host.files.change).toHaveBeenCalledOnce();
    expect(reopened.shareViewEdited).toHaveBeenCalledOnce();
  });

  it("refuses ended access, live revocation, scope loss, and stale operations before staging", async () => {
    for (const refusal of ["ended", "revoked", "scope", "stale"] as const) {
      const f = fixture();
      if (refusal === "ended") f.host.resolved.ended = true;
      if (refusal === "revoked")
        f.host.checkAuthority.mockRejectedValue(new ShareUnavailableError());
      if (refusal === "scope")
        f.host.checkAuthority.mockResolvedValue({ selector: { ...selector, paths: ["private"] } });
      if (refusal === "stale")
        f.host.assertCurrent.mockImplementation(() => {
          throw new Error("stale workspace");
        });
      await expect(createReceivedShareRecord(input, f.host)).rejects.toThrow();
      expect(f.host.files.change).not.toHaveBeenCalled();
    }
  });

  it("refuses a name held by another identity, invalid names, and a non-document Collection", async () => {
    const f = fixture();
    f.texts.set("trip/Tasks/One.md", "---\nid: rec_bbbbbbbbbbbbbbbbbbbbbbbbbb\n---\n");
    await expect(createReceivedShareRecord(input, f.host)).rejects.toThrow("already exists");
    await expect(
      createReceivedShareRecord({ ...input, name: "../escape" }, f.host),
    ).rejects.toThrow("plain file name");
    f.texts.set("trip/Tasks/collection.yaml", "broken: [");
    await expect(createReceivedShareRecord({ ...input, name: "Two" }, f.host)).rejects.toThrow(
      "document schema",
    );
    expect(f.host.files.change).not.toHaveBeenCalled();
  });
});
