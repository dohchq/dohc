import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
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
import { readLocalStateFrom } from "./workspaceLocalState";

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
  readLocalStateFrom(null);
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
  const beforeRead = { run: async () => undefined as void };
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
      await beforeRead.run();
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
    beforeRead,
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
  it("narrows ordinary scoped listings while complete workspace listings stay complete", async () => {
    const test = await fixture();
    await test.disk("notes/a.md", "---\nicon: 🚀\n---\n");
    await test.disk("notes/deep/b.md", "nested");
    await test.disk("other/c.md", "unrelated");
    const port = test.reads.ownedWorkspaceReadsFor(test.attached);
    const listed = await port.listFiles({ path: "notes", recursive: false });
    expect(listed.files).toEqual([
      expect.objectContaining({
        path: "notes/a.md",
        icon: "🚀",
        contentIdentity: expect.any(String),
      }),
    ]);
    expect((await test.reads.listOwnedWorkspaceFilesFor(test.attached)).files).toHaveLength(3);
  });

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

  it.each([{ shareMounts: [] }])(
    "refuses damaged mount paths while keeping ordinary files: %j",
    async ({ shareMounts }) => {
      const test = await fixture();
      Object.assign(test.workspace, { shareMounts });
      const attached = { ...test.attached, shareMounts } as unknown as typeof test.attached;
      await test.disk("local.md", "local");
      await test.disk("shared-with-me/alice/stale.md", "stale");
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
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
      if (Array.isArray(shareMounts) && shareMounts.length > 0) {
        expect(logged).toHaveBeenCalledTimes(2);
      }
    },
  );

  async function holdBack(test: Awaited<ReturnType<typeof fixture>>, paths: string[]) {
    readLocalStateFrom({
      currentBinding: () => ({ localStateReady: true }),
      localStateOpenAt: async () => ({ current: () => true }),
    });
    const records = join(test.rootPath, test.path(".dohc/local/share-refresh"));
    await mkdir(records, { recursive: true, mode: 0o700 });
    await writeFile(
      join(records, "share-collision-record.json"),
      JSON.stringify({ shareId: mount.shareId, paths }),
      { mode: 0o600 },
    );
  }

  // On a disk that ignores case, Notes.md is held behind notes.md, which owns
  // the one file and stays searchable.
  async function holdSpellingBehindOwner(mode: "standalone" | "mount") {
    const test = await fixture(mode);
    await test.disk("probe.md", "");
    const ignoresCase = await readFile(join(test.rootPath, "PROBE.md")).then(
      () => true,
      () => false,
    );
    await rm(join(test.rootPath, "probe.md"));
    test.canonical.set("notes.md", { kind: "text", bytes: Buffer.from("n\n") });
    test.canonical.set("Notes.md", { kind: "text", bytes: Buffer.from("N\n") });
    await test.disk(test.path("notes.md"), "n\n");
    await holdBack(test, ["Notes.md"]);
    return { test, ignoresCase };
  }

  it("refuses to open a mounted spelling held behind another", async (context) => {
    const { test, ignoresCase } = await holdSpellingBehindOwner("mount");
    if (!ignoresCase) context.skip("this disk keeps case apart");
    // As main's ensureOwnedProjectionCurrent composes them for open and reveal.
    const open = async (requested: string) => {
      const routed = await test.reads.shareViewFilesTargetForPath(test.workspace, requested);
      if (routed === null) throw new Error("Expected a shared path");
      return test.repair.run({
        rootPath: test.rootPath,
        target: routed.target,
        path: { resolved: routed.path, requested },
      });
    };
    await expect(open(test.path("Notes.md"))).rejects.toThrow(
      /Notes\.md and notes\.md as the same name/,
    );
    await expect(open(test.path("notes.md"))).resolves.toEqual(new Set(["Notes.md"]));
  });
});

it.each(["local"] as const)(
  "looks up exact %s owner files without the complete listing",
  async (mode) => {
    const test = await fixture(mode);
    await test.disk(test.path("present.txt"), "raw");
    await test.disk(test.path("folder/child.txt"), "child");
    await test.disk(test.path("excluded.txt"), "raw only");
    test.canonical.set("present.txt", { kind: "text", bytes: Buffer.from("owner") });
    const list = vi.spyOn(test.reads, "listOwnedWorkspaceFilesFor");
    const paths = [
      "present.txt",
      "folder",
      "missing",
      ...(mode === "local" ? [] : ["excluded.txt"]),
    ].map(test.path);
    const found = await test.reads.lookupOwnedWorkspaceFilesFor(test.attached, paths);
    expect(found.files.map((file) => file.path)).toEqual([test.path("present.txt")]);
    expect(list).not.toHaveBeenCalled();
    expect(test.store.listTextFileMetadata).not.toHaveBeenCalled();
    if (mode !== "local")
      expect(test.store.resolveFiles).toHaveBeenCalledWith(
        expect.objectContaining({
          versionId: "main",
          targets: expect.arrayContaining([{ path: "present.txt" }]),
        }),
      );
  },
);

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

it.each(["shared-with-me"])(
  "hides a bare projection-root disk file %s when the registry exists",
  async (path) => {
    const test = await fixture();
    const attached = { ...test.attached, shareMounts: [] };
    await test.disk(path, "not an owned file");
    await test.disk("local.md", "local");
    const listed = await test.reads.listOwnedWorkspaceFilesFor(attached);
    const found = await test.reads.lookupOwnedWorkspaceFilesFor(attached, [path, "local.md"]);
    expect(found.files.map((file) => file.path)).toEqual(["local.md"]);
    expect(found.files.map((file) => file.path)).toEqual(listed.files.map((file) => file.path));
  },
);

it("uses listCachedFiles for unscoped ownedWorkspaceReadsFor.listFiles and bypasses it for scoped reads", async () => {
  const test = await fixture();
  await test.disk("notes/a.md", "# A");
  await test.disk("app/index.html", "<h1>App</h1>");
  const listDiskFiles = vi.fn(async (rootPath: string, scope?: { path?: string }) => {
    const { listFiles } = await import("./workspaceFiles");
    return listFiles(rootPath, scope);
  });
  const cachedListing = {
    files: [{ path: "app/index.html", kind: "file" as const }],
    folders: ["app"],
  };
  const listCachedFiles = vi.fn(async () => cachedListing);
  const reads = createDesktopWorkspaceReads({
    withPhysicalWorkspaceOperation: (id, work) => test.authority.withOperation(id, work),
    isRecordValue: (value): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value),
    desktopEngine: { startup: Promise.resolve(true) },
    shareViewFiles: {
      read: unused,
      list: unused,
      lookup: unused,
    },
    ensureOwnedProjectionTargetCurrent: test.repair.run,
    listDiskFiles,
    listCachedFiles,
  });
  const owned = reads.ownedWorkspaceReadsFor(test.attached);
  await expect(owned.listFiles()).resolves.toEqual(cachedListing);
  expect(listCachedFiles).toHaveBeenCalledTimes(1);
  expect(listDiskFiles).not.toHaveBeenCalled();

  const scoped = await owned.listFiles({ path: "notes" });
  expect(scoped.files.map((file) => file.path)).toEqual(["notes/a.md"]);
  expect(listCachedFiles).toHaveBeenCalledTimes(1);
  expect(listDiskFiles).toHaveBeenCalledTimes(1);
});
