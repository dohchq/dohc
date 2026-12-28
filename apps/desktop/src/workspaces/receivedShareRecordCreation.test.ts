import { describe, expect, it, vi } from "vitest";
import { ShareUnavailableError } from "@dohc/workspace-contracts/relay";
import { CreateCollectionRecordPayload } from "../ipc/bridgeContract";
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
  it.each([
    ["One", "One 2"],
    ["a".repeat(197) + "🌱b", "a".repeat(197) + " 2"],
    ["界".repeat(84), "界".repeat(83) + " 2"],
    ["🌱".repeat(63), "🌱".repeat(62) + " 2"],
    // One grapheme fits the original filename but leaves no room for the suffix.
    ["a" + "\u0301".repeat(125), "Untitled 2"],
  ])("resumes numbered %s after losing the create reply", async (name, numbered) => {
    const f = fixture();
    f.texts.set("trip/Tasks/" + name + ".md", "existing");
    vi.mocked(f.host.files.change).mockImplementationOnce(async (_lease, _target, change) => {
      if (change.kind !== "create") throw Error("Expected create");
      f.texts.set(change.path, change.initialText);
      return {
        status: "indeterminate",
        kind: "create",
        possibleEffects: [],
        projection: "pending",
        message: "reply lost",
      };
    });
    const partial = await createReceivedShareRecord(
      { ...input, name, recordId: undefined },
      f.host,
    );
    if (!("kind" in partial)) throw Error("Expected a retry");
    const retry = await createReceivedShareRecord(
      CreateCollectionRecordPayload.parse({
        ...input,
        recordId: partial.retry.recordId,
        name: partial.retryName,
      }),
      f.host,
    );
    expect(retry).toMatchObject({
      path: "trip/Tasks/" + numbered + ".md",
      recordId: partial.retry.recordId,
    });
    expect(f.host.files.change).toHaveBeenCalledOnce();
    expect(f.texts.get("trip/Tasks/" + name + ".md")).toBe("existing");
  });

  it("fits a numbered draft when the original path already takes 1,024 bytes", async () => {
    const f = fixture();
    const folder = "trip/" + Array(4).fill("d".repeat(249)).join("/");
    f.host.collectionPath = folder;
    f.texts.set(folder + "/collection.yaml", "name: Tasks\nfields: {}\n");
    const name = "a".repeat(16);
    f.texts.set(folder + "/" + name + ".md", "existing");
    const result = await createReceivedShareRecord(
      { ...input, collectionPath: folder, name, recordId: undefined },
      f.host,
    );
    expect(result).toMatchObject({ path: folder + "/" + "a".repeat(14) + " 2.md" });
  });

  // A joined workspace's grant is the whole workspace, with no paths.
  it("creates no record in a copy left from a membership", async () => {
    const f = fixture();
    f.host.resolved.grantedSelector = {
      paths: [],
      versionId: null,
      access: "edit",
      wholeWorkspace: true,
    };
    await expect(createReceivedShareRecord(input, f.host)).rejects.toThrow(
      "This Collection does not have Edit access.",
    );
    expect(f.host.files.change).not.toHaveBeenCalled();
  });

  it("creates a record in a list a canvas share includes, and not in a folder beside or inside it", async () => {
    const grant = { paths: ["canvas-1"], versionId: null, access: "edit" as const };
    const made = (collectionFolders?: string[]) => {
      const f = fixture();
      const shared = { ...grant, ...(collectionFolders ? { collectionFolders } : {}) };
      f.host.resolved.grantedSelector = shared;
      f.host.checkAuthority.mockResolvedValue({ selector: shared });
      return createReceivedShareRecord(input, f.host);
    };
    expect(await made(["trip/Tasks"])).toMatchObject({ path: "trip/Tasks/One.md" });
    for (const folders of [undefined, ["trip"], ["trip/Tasks/Done"]])
      await expect(made(folders)).rejects.toThrow();
  });

  it("refuses ended access, live revocation, scope loss, and stale operations before staging", async () => {
    for (const refusal of ["ended", "revoked", "scope", "lowered", "stale"] as const) {
      const f = fixture();
      if (refusal === "ended") f.host.resolved.ended = true;
      if (refusal === "revoked")
        f.host.checkAuthority.mockRejectedValue(new ShareUnavailableError());
      if (refusal === "scope")
        f.host.checkAuthority.mockResolvedValue({ selector: { ...selector, paths: ["private"] } });
      if (refusal === "lowered")
        f.host.checkAuthority.mockResolvedValue({ selector: { ...selector, access: "view" } });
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
