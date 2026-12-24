import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import { createDesktopWorkspaceReads } from "./desktopWorkspaceReads";
import { createOwnedProjectionRepairer } from "./ownedProjectionRepair";
import type { RegistryEntry, ShareMountRecord } from "./registryStore";
import { assertRealMountRoot } from "./shareMounts";
import { createShareViewFiles, type ShareViewFilesStore } from "./shareViewFiles";
import { resolveRegisteredShareViewFilesTarget } from "./shareViewFilesTarget";
import { createWorkspaceAuthorityOwner } from "./workspaceAuthorityOwner";
import { createTestScratch } from "./testTemp";

const selector = { paths: [], versionId: "main", access: "view" } as const;
const mount: ShareMountRecord = {
  shareId: "share-a",
  label: "alice",
  granterEmail: "alice@example.com",
  relayUrl: "https://relay.example",
  grantedSelector: { ...selector, paths: [] },
};
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const unused = (): never => {
  throw new Error("Unexpected external operation");
};

afterEach(() => {
  vi.restoreAllMocks();
});

async function fixture(mode: "local" | "standalone" | "mount" = "local") {
  const rootPath = await createTestScratch("desktop-workspace-reads-");
  const workspace: RegistryEntry = {
    workspaceId: "workspace-a",
    rootPath,
    kind: "personal",
    mode: "local-first",
    ...(mode === "standalone"
      ? {
          shareView: {
            shareId: mount.shareId,
            granterEmail: mount.granterEmail,
            genericChatWritable: false,
            grantedSelector: { ...selector, paths: [] },
          },
        }
      : {}),
    ...(mode === "mount" ? { shareMounts: [mount] } : {}),
  };
  if (mode === "mount")
    await mkdir(join(rootPath, "shared-with-me", mount.label), { recursive: true });
  const authority = createWorkspaceAuthorityOwner({
    findWorkspace: (id) => (id === workspace.workspaceId ? workspace : null),
    canonicalizeRoot: (root) => root,
    createState: () => ({}),
  });
  const attached = await authority.withOperation(
    workspace.workspaceId,
    (operation) => operation.workspace,
  );
  const canonical = new Map<string, { kind: "text" | "binary"; bytes: Buffer }>();
  const store = {
    ensureMainVersion: vi.fn(async () => ({ id: "main" })),
    resolveFiles: vi.fn(async ({ targets }: { targets: { path: string }[] }) => ({
      versionId: "main",
      results: targets.map(({ path }) =>
        canonical.has(path)
          ? { status: "found", objectId: `object:${path}`, path }
          : { status: "absent" },
      ),
    })),
    readTextFile: vi.fn(async ({ path }: { path: string }) => {
      const row = canonical.get(path);
      return row
        ? {
            path,
            contentKind: row.kind,
            text: row.bytes.toString("utf8"),
            sha256: hash(row.bytes),
            latestMomentId: `moment:${path}`,
          }
        : null;
    }),
    getMoment: vi.fn(async () => ({ payload: { before: null } })),
    readBinaryFile: vi.fn(async ({ path }: { path: string }) => canonical.get(path)?.bytes ?? null),
    listTextFileMetadata: vi.fn(async (input?: { under?: string }) =>
      [...canonical]
        .filter(([path]) => input?.under === undefined || path.startsWith(input.under + "/"))
        .map(([path, row]) => ({
          path,
          objectId: `object:${path}`,
          contentKind: row.kind,
          byteLength: row.bytes.length,
          sha256: hash(row.bytes),
          updatedAtMs: 1,
          latestMomentId: `moment:${path}`,
          hasYdocMarker: false,
        })),
    ),
  };
  const shareViewFiles = createShareViewFiles({
    signedInAccount: { settle: async () => undefined, current: () => null },
    resolveTarget: (target) => resolveRegisteredShareViewFilesTarget(workspace, target),
    openStore: () => store as unknown as ShareViewFilesStore,
    resolveRelay: async () => null,
    pull: unused,
    recordRefusals: unused,
    updateUnsavedPaths: async () => undefined,
    markEnded: unused,
    retireTarget: unused,
    assertProjectionRoot: async (target) => {
      if (target.kind === "mount" && target.mountLabel) {
        await assertRealMountRoot(target.schedulingRootPath, target.mountLabel);
      }
    },
    createMount: unused,
    removeMount: unused,
  });
  const startupAccessed = deferred();
  const startup = { promise: Promise.resolve(true) };
  const lateReads: string[] = [];
  const repair = { run: createOwnedProjectionRepairer(shareViewFiles) };
  const reads = createDesktopWorkspaceReads({
    withPhysicalWorkspaceOperation: (id, work) => authority.withOperation(id, work),
    isRecordValue: (value): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value),
    get desktopEngine() {
      lateReads.push("engine");
      return {
        get startup() {
          startupAccessed.resolve();
          return startup.promise;
        },
      };
    },
    get shareViewFiles() {
      lateReads.push("files");
      return shareViewFiles;
    },
    get ensureOwnedProjectionTargetCurrent() {
      lateReads.push("repair");
      return repair.run;
    },
  });
  async function disk(path: string, content: string | Buffer) {
    await mkdir(dirname(join(rootPath, path)), { recursive: true });
    await writeFile(join(rootPath, path), content);
  }
  return {
    rootPath,
    workspace,
    attached,
    authority,
    canonical,
    store,
    startup,
    startupAccessed,
    lateReads,
    repair,
    reads,
    disk,
    path: (path: string) => (mode === "mount" ? `shared-with-me/alice/${path}` : path),
  };
}

describe("desktop workspace reads", () => {
  it("waits for standalone startup and reads canonical text and asset bytes", async () => {
    const test = await fixture("standalone");
    const handshake = deferred<boolean>();
    test.startup.promise = handshake.promise;
    test.canonical.set("note.md", { kind: "text", bytes: Buffer.from("canonical") });
    test.canonical.set("picture.png", { kind: "binary", bytes: Buffer.from([4, 5, 6]) });
    await test.disk(test.path("note.md"), "stale projection");
    await test.disk(test.path("picture.png"), Buffer.from([9]));
    const reading = test.reads.readOwnedWorkspaceText(test.workspace, test.path("note.md"));
    try {
      await test.startupAccessed.promise;
      expect(test.store.ensureMainVersion).not.toHaveBeenCalled();
      const target = await test.reads.shareViewFilesTargetForPath(
        test.workspace,
        test.path("note.md"),
      );
      expect(target).toEqual({
        path: "note.md",
        target: { kind: "standalone", workspaceId: "workspace-a" },
      });
      handshake.resolve(true);
      expect(await reading).toMatchObject({ text: "canonical", contentHash: hash("canonical") });
      expect(
        await test.reads.readOwnedWorkspaceAssetFor(test.attached, test.path("picture.png")),
      ).toMatchObject({ bytes: Buffer.from([4, 5, 6]), mediaType: "image/png" });
      expect(await readFile(join(test.rootPath, test.path("note.md")), "utf8")).toBe(
        "stale projection",
      );
    } finally {
      handshake.resolve(true);
      await Promise.allSettled([reading]);
    }
  });

  it("refuses damaged mount paths while keeping ordinary files", async () => {
    const test = await fixture();
    Object.assign(test.workspace, { shareMounts: [] });
    const attached = { ...test.attached, shareMounts: [] };
    await test.disk("local.md", "local");
    await test.disk("shared-with-me/alice/stale.md", "stale");
    const listed = await test.reads.listOwnedWorkspaceFilesFor(attached);
    expect(listed.files.map((file) => file.path)).toEqual(["local.md"]);
    expect(
      await test.reads
        .ownedWorkspaceReadsFor(attached)
        .listFiles({ path: "shared-with-me", recursive: false }),
    ).toEqual({ files: [], folders: ["shared-with-me"] });
    await expect(
      test.reads.readOwnedWorkspaceTextFor(attached, "shared-with-me/alice/stale.md"),
    ).rejects.toThrow();
    expect(test.store.listTextFileMetadata).not.toHaveBeenCalled();
    expect(test.lateReads).toContain("engine");
  });
});

it("rejects a failed canonical mount lookup after repair rather than selecting the root app", async () => {
  const test = await fixture("mount");
  await test.disk("index.html", "<h1>root</h1>");
  const repair = vi.fn(async () => new Set<string>());
  test.repair.run = repair;
  const error = Error("Canonical mount lookup failed");
  test.store.resolveFiles.mockRejectedValueOnce(error);
  const { createOwnedSiteCatalog } = await import("./ownedSiteCatalog");
  const catalog = createOwnedSiteCatalog({ reads: test.reads.ownedWorkspaceReadsFor });
  await expect(catalog.get(test.attached, "shared-with-me/alice/app/x")).rejects.toBe(error);
  expect(repair).toHaveBeenCalledOnce();
  test.store.resolveFiles.mockClear();
  expect(
    (await test.reads.lookupOwnedWorkspaceFilesFor(test.attached, ["index.html"])).files,
  ).toEqual([expect.objectContaining({ path: "index.html" })]);
  expect(test.store.resolveFiles).not.toHaveBeenCalled();
});
