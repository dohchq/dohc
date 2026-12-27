import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { WorkspacePathListing } from "../ipc/bridgeContract";
import { overlayCanonicalShareMountFiles } from "./shareMounts";
import type { ShareViewFilesTarget } from "./shareViewFiles";
import { createOwnedWorkspaceReadPort } from "./ownedWorkspaceReadPort";
import { listFiles } from "./workspaceFiles";
import { createTestScratch } from "./testTemp";

const WORKSPACE_ID = "workspace-owner-test";
const HEALTHY_SHARE_ID = "healthy-share";
const DAMAGED_SHARE_ID = "damaged-share";
const mounts = [
  { shareId: HEALTHY_SHARE_ID, label: "healthy" },
  { shareId: DAMAGED_SHARE_ID, label: "damaged" },
];

function shareTarget(shareId: string): ShareViewFilesTarget {
  return { kind: "mount", workspaceId: WORKSPACE_ID, shareId };
}

function shareId(target: ShareViewFilesTarget): string {
  if (target.kind !== "mount") throw new Error("Expected a mount target");
  return target.shareId;
}

describe("createOwnedWorkspaceReadPort", () => {
  it("filters failed subtrees and exact held spellings from lookups and search", async () => {
    const paths = [
      "local.md",
      "team",
      "team/drop",
      "team/drop/sub/file.md",
      "team/dropbox/file.md",
      "team/Drop/file.md",
      "other/deep/drop/file.md",
      "healthy/Held.md",
      "healthy/held.md",
    ];
    const visible = [
      "local.md",
      "team",
      "team/dropbox/file.md",
      ...(process.platform === "win32" ? [] : ["team/Drop/file.md"]),
      "healthy/held.md",
    ];
    const listing = (entries: string[]) => ({
      files: entries.map((path) => ({ path, kind: "file" as const })),
      folders: entries,
    });
    const lookupFiles = vi.fn(async () => listing(paths));
    const port = createOwnedWorkspaceReadPort({
      hasShareState: true,
      searchSources: [
        { target: shareTarget(DAMAGED_SHARE_ID), prefix: "team/drop" },
        { target: shareTarget(HEALTHY_SHARE_ID), prefix: "healthy" },
        { target: shareTarget("other"), prefix: "other/deep/drop" },
      ],
      repairProjection: async (target) => {
        if (shareId(target) !== HEALTHY_SHARE_ID) throw new Error("unavailable");
        return new Set(["Held.md"]);
      },
      listFiles: async () => listing(paths),
      lookupFiles,
    });

    const lookup = await port.prepareLookup();
    expect(await lookup.lookupFiles(paths)).toEqual(listing(visible));
    expect(lookupFiles).toHaveBeenCalledWith(visible);
    const search = await port.prepareSearch();
    expect(search.listing).toEqual(listing(visible));
    expect(search.allowPath("team/drop/sub/file.md")).toBe(false);
    expect(search.allowPath("healthy/Held.md")).toBe(process.platform === "win32");
  });

  it("keeps ordinary and healthy search results when another mount is damaged", async () => {
    const root = await createTestScratch("dohc-owned-search-");
    await mkdir(join(root, "notes"), { recursive: true });
    await mkdir(join(root, "shared-with-me", "healthy"), { recursive: true });
    await mkdir(join(root, "shared-with-me", "damaged"), { recursive: true });
    await writeFile(join(root, "notes", "ordinary.md"), "ordinary needle\n");
    await writeFile(
      join(root, "shared-with-me", "damaged", "recipient-only.md"),
      "damaged needle\n",
    );

    const healthyCanonical: WorkspacePathListing = {
      files: [{ path: "missing.md", kind: "file" as const }],
      folders: [] as string[],
    };
    const listCanonical = vi.fn(async (mount: (typeof mounts)[number]) => {
      if (mount.shareId === DAMAGED_SHARE_ID) throw new Error("damaged owner");
      return healthyCanonical;
    });
    const repaired: string[] = [];
    const failures: string[] = [];
    const port = createOwnedWorkspaceReadPort({
      lookupFiles: async () => {
        throw Error("Unexpected exact lookup");
      },
      listFiles: async () =>
        overlayCanonicalShareMountFiles({
          disk: await listFiles(root),
          mounts,
          listCanonical,
        }),
      hasShareState: true,
      searchSources: mounts.map((mount) => ({
        target: shareTarget(mount.shareId),
        prefix: `shared-with-me/${mount.label}`,
      })),
      repairProjection: async (target) => {
        const id = shareId(target);
        repaired.push(id);
        if (id === DAMAGED_SHARE_ID) throw new Error("damaged projection");
        await writeFile(join(root, "shared-with-me", "healthy", "missing.md"), "healthy needle\n");
        return new Set<string>();
      },
      onSearchSourceFailure: (source) => failures.push(shareId(source.target)),
    });
    const prepared = await port.prepareSearch();
    expect(prepared.listing?.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "notes/ordinary.md" }),
        expect.objectContaining({ path: "shared-with-me/healthy/missing.md" }),
      ]),
    );
    expect(prepared.listing?.files).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "shared-with-me/damaged/recipient-only.md",
        }),
      ]),
    );
    expect(prepared.allowPath("shared-with-me/healthy/missing.md")).toBe(true);
    expect(prepared.allowPath("shared-with-me/damaged/recipient-only.md")).toBe(false);
    expect(repaired).toEqual([HEALTHY_SHARE_ID, DAMAGED_SHARE_ID]);
    expect(failures).toEqual([DAMAGED_SHARE_ID]);
  });
});
