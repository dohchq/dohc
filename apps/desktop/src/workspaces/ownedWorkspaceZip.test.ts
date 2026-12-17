import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTestScratch } from "./testTemp";
import {
  collectOwnedWorkspaceZipEntries,
  ownedZipProjectionPlan,
  type OwnedZipShareRequest,
} from "./ownedWorkspaceZip";

async function workspaceRoot(): Promise<string> {
  const root = await createTestScratch("dohc-owned-zip-");
  await mkdir(join(root, "notes"), { recursive: true });
  await writeFile(join(root, "notes", "local.md"), "local");
  await mkdir(join(root, "shared-with-me", "owner"), { recursive: true });
  await writeFile(join(root, "shared-with-me", "owner", "stale.md"), "recipient cache");
  return root;
}

function canonicalShareCollector() {
  return vi.fn(async (request: OwnedZipShareRequest) => ({
    entries: [{ path: "canonical.md", data: Buffer.from("owner bytes") }],
    baseName: request.rootName,
  }));
}

describe("ownedZipProjectionPlan", () => {
  it("replaces raw projections in a whole-workspace export", () => {
    const plan = ownedZipProjectionPlan({
      kind: "workspace-root",
      archiveRoot: null,
    });

    expect(plan.keepDiskEntry("notes/local.md")).toBe(true);
    expect(plan.keepDiskEntry("shared-with-me/owner/recipient-only.md")).toBe(false);
    expect(plan.mountArchivePrefix("owner")).toBe("shared-with-me/owner");
  });

  it("uses resolved ownership when an export aliases the workspace root", async () => {
    const root = await workspaceRoot();
    await symlink(root, join(root, "workspace-alias"), "dir");
    const collectShare = canonicalShareCollector();

    const exported = await collectOwnedWorkspaceZipEntries({
      workspace: {
        workspaceId: "host",
        rootPath: root,
        shareMounts: [{ shareId: "share-owner", label: "owner" }],
      },
      relativePath: "workspace-alias",
      collectShare,
    });

    expect(exported.entries.map((entry) => entry.path)).toEqual([
      "workspace-alias/notes/local.md",
      "workspace-alias/shared-with-me/owner/canonical.md",
    ]);
    expect(collectShare).toHaveBeenCalledWith({
      target: {
        kind: "mount",
        workspaceId: "host",
        shareId: "share-owner",
      },
      rootName: "owner",
    });
  });

  it("never reads cached bytes through an alias to the projection root", async () => {
    const root = await workspaceRoot();
    await symlink(join(root, "shared-with-me"), join(root, "inbox"), "dir");
    const collectShare = canonicalShareCollector();

    const exported = await collectOwnedWorkspaceZipEntries({
      workspace: {
        workspaceId: "host",
        rootPath: root,
        shareMounts: [{ shareId: "share-owner", label: "owner" }],
      },
      relativePath: "inbox",
      collectShare,
    });

    expect(exported.entries.map((entry) => entry.path)).toEqual(["inbox/owner/canonical.md"]);
  });
});
