import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkspaceFileProtocol } from "../security/workspaceFileProtocol";
import { deferred } from "../testing/deferred";
import { resolveOwnedWorkspaceSharePath } from "./ownedWorkspaceFileReader";
import { createDesktopWorkspaceReads } from "./desktopWorkspaceReads";
import { createOwnedProjectionRepairer } from "./ownedProjectionRepair";
import type { RegistryEntry, ShareMountRecord } from "./registryStore";
import { assertRealMountRoot } from "./shareMounts";
import { createShareViewFiles, type ShareViewFilesStore } from "./shareViewFiles";
import { resolveRegisteredShareViewFilesTarget } from "./shareViewFilesTarget";
import { createWorkspaceAuthorityOwner } from "./workspaceAuthorityOwner";
import { createTestScratch } from "./testTemp";
import { readLocalStateFrom } from "./workspaceLocalState";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, readdir: vi.fn(fs.readdir) };
});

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
            objectId: `object:${path}`,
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
  const engine = new VersionedLoopbackEngine();
  const adapter = new VersionedLiveAdapter(
    { close() {}, sendRequest: (request) => engine.sendRequest(request) },
    workspace.workspaceId,
    { workspaceId: workspace.workspaceId },
  );
  const reads = createDesktopWorkspaceReads({
    withPhysicalWorkspaceOperation: (id, work) => authority.withOperation(id, work),
    withEngineAdapter: async (entry, work) => {
      expect(entry.attachmentId).toBe(attached.attachmentId);
      return work(adapter);
    },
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
    shareViewFiles,
    get ensureOwnedProjectionTargetCurrent() {
      return repair.run;
    },
  });
  async function disk(path: string, content: string | Buffer) {
    await mkdir(dirname(join(rootPath, path)), { recursive: true });
    await writeFile(join(rootPath, path), content);
  }
  return {
    rootPath,
    engine,
    adapter,
    workspace,
    attached,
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
  it("refuses a replacement at the attached path both before and after the engine sees the move", async () => {
    const { workspace, disk, rootPath, engine, reads } = await fixture();
    const protocol = createWorkspaceFileProtocol({
      findWorkspace: (id) => (id === workspace.workspaceId ? workspace : null),
      readOwnedWorkspaceAsset: reads.readOwnedWorkspaceAsset,
      isTrustedFrame: (url) => url === "file:///app/index.html",
    });
    const headers = new Headers();
    protocol.admit(
      { frame: { parent: null, url: "file:///app/index.html" }, requestHeaders: {} },
      (result) => {
        if ("requestHeaders" in result)
          for (const [key, value] of Object.entries(result.requestHeaders)) headers.set(key, value);
      },
    );
    const load = (query: string) =>
      protocol.handle(new Request(`dohc-file://workspace-a/A.png${query}`, { headers }));
    const query = "?objectId=object%26a";
    const original = Buffer.from([137, 80, 78, 71, 0, 255]);
    const replacement = Buffer.from([137, 80, 78, 71, 0, 128]);
    const record = (path: string, objectId: string, bytes: Buffer) =>
      engine.seedBinaryFile({
        workspace: workspace.workspaceId,
        path,
        objectId,
        bytes: [...bytes],
      });
    await disk("A.png", original);
    record("A.png", "object&a", original);
    expect(Buffer.from(await (await load(query)).arrayBuffer())).toEqual(original);
    await rename(join(rootPath, "A.png"), join(rootPath, "moved.png"));
    await disk("A.png", replacement);
    expect((await load(query)).status).toBe(404);
    record("moved.png", "object&a", original);
    record("A.png", "replacement", replacement);
    expect((await load(query + "&r=1")).status).toBe(404);
    expect(Buffer.from(await (await load("?objectId=replacement")).arrayBuffer())).toEqual(
      replacement,
    );
    expect(Buffer.from(await (await load("")).arrayBuffer())).toEqual(replacement);
  });

  it("uses the tracked image in the active version and fails closed when no head exists", async () => {
    const { workspace, reads, disk, engine, adapter } = await fixture();
    const { workspaceId } = workspace;
    const path = "Sketch.svg";
    const text = "<svg/>";
    await disk(path, text);
    engine.seedTextFile({ workspace: workspaceId, path, text, objectId: "main-image" });
    const draft = await adapter.createNamedVersion({
      workspaceId,
      fromVersionId: "main",
      name: "Draft",
    });
    await adapter.setActiveVersion({ workspaceId, versionId: draft.id });
    engine.seedTextFile({
      workspace: workspaceId,
      versionId: draft.id,
      path,
      text,
      objectId: "draft-image",
    });
    const [attachment] = (await adapter.resolveFiles({ workspaceId, targets: [{ path }] })).results;
    if (attachment?.status !== "found") throw new Error("Expected a tracked attachment");
    const load = (id: string) => reads.readOwnedWorkspaceAsset(workspace, path, id);
    await expect(load(attachment.objectId)).resolves.toMatchObject({ bytes: Buffer.from(text) });
    await expect(load("main-image")).rejects.toThrow();
    await disk("missing.png", "untracked");
    await expect(
      reads.readOwnedWorkspaceAsset(workspace, "missing.png", "untracked"),
    ).rejects.toThrow();
  });

  it.each(["standalone", "mount"] as const)(
    "checks %s attachments against the share owner",
    async (mode) => {
      const test = await fixture(mode);
      const path = test.path("A.png");
      const bytes = Buffer.from([1, 2, 3]);
      test.canonical.set("A.png", { kind: "binary", bytes });
      await test.disk(path, "stale projection");
      const load = (id: string) => test.reads.readOwnedWorkspaceAsset(test.workspace, path, id);
      await expect(load("object:A.png")).resolves.toMatchObject({ bytes });
      await expect(load("moved")).rejects.toThrow();
      test.store.readBinaryFile.mockResolvedValueOnce(Buffer.from([4, 5, 6]));
      await expect(load("object:A.png")).rejects.toThrow();
    },
  );

  it("narrows ordinary scoped listings while complete workspace listings stay complete", async () => {
    const test = await fixture();
    await test.disk("notes/a.md", "---\nicon: 🚀\n---\n");
    await test.disk("notes/deep/b.md", "nested");
    await test.disk("other/c.md", "unrelated");
    const port = test.reads.ownedWorkspaceReadsFor(test.attached);
    const listed = await port.listFiles({ path: "notes", recursive: false });
    expect(listed.files).toEqual([{ path: "notes/a.md", kind: "file" }]);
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
      const target = await resolveOwnedWorkspaceSharePath(test.attached, test.path("note.md"));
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

  it("keeps the projection root spelling and only skips descendants with a registry", async () => {
    const test = await fixture();
    const projection = "Shared-With-Me";
    const stale = `${projection}/alice/stale.md`;
    const local = "notes/shared-with-me/local.md";
    await test.disk(stale, "old");
    await test.disk(local, "local");
    const scope = { path: ".", skipShareProjection: true };
    const plain = await test.reads.listOwnedWorkspaceFilesFor(test.attached, scope);
    expect(plain.files.map((file) => file.path)).toContain(stale);

    vi.mocked(readdir).mockClear();
    const listed = await test.reads.listOwnedWorkspaceFilesFor({
      ...test.attached,
      shareMounts: [],
    });
    expect(listed.files.map((file) => file.path)).toEqual([local]);
    expect(listed.folders).toContain(projection);
    expect(vi.mocked(readdir).mock.calls.map(([path]) => path)).not.toContain(
      join(test.rootPath, projection),
    );
  });

  it("lists a shallow mounted folder from the canonical store without walking the projection", async () => {
    const test = await fixture("mount");
    await test.disk(test.path("notes/stale.md"), "old");
    for (const path of ["notes/new.md", "notes/deep/page.md"]) {
      test.canonical.set(path, { kind: "text", bytes: Buffer.from("new") });
    }
    vi.mocked(readdir).mockClear();
    const listed = await test.reads.listOwnedWorkspaceFilesFor(test.attached, {
      path: test.path("notes"),
      recursive: false,
    });
    expect(listed).toEqual({
      files: [{ path: test.path("notes/new.md"), kind: "file" }],
      folders: [test.path("notes"), test.path("notes/deep")],
    });
    expect(vi.mocked(readdir).mock.calls.map(([path]) => path)).toEqual([test.rootPath]);
  });

  it("hides stale shared files with an empty mount registry while keeping ordinary files", async () => {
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
      const routed = await resolveOwnedWorkspaceSharePath(test.attached, requested);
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

it("looks up exact local owner files without the complete listing", async () => {
  const test = await fixture("local");
  await test.disk(test.path("present.txt"), "raw");
  await test.disk(test.path("folder/child.txt"), "child");
  test.canonical.set("present.txt", { kind: "text", bytes: Buffer.from("owner") });
  const list = vi.spyOn(test.reads, "listOwnedWorkspaceFilesFor");
  const paths = ["present.txt", "folder", "missing"].map(test.path);
  const found = await test.reads.lookupOwnedWorkspaceFilesFor(test.attached, paths);
  expect(found.files.map((file) => file.path)).toEqual([test.path("present.txt")]);
  expect(list).not.toHaveBeenCalled();
  expect(test.store.listTextFileMetadata).not.toHaveBeenCalled();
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

it("hides a bare shared-with-me disk file when the registry exists", async () => {
  const path = "shared-with-me";
  const test = await fixture();
  const attached = { ...test.attached, shareMounts: [] };
  await test.disk(path, "not an owned file");
  await test.disk("local.md", "local");
  const listed = await test.reads.listOwnedWorkspaceFilesFor(attached);
  const found = await test.reads.lookupOwnedWorkspaceFilesFor(attached, [path, "local.md"]);
  expect(found.files.map((file) => file.path)).toEqual(["local.md"]);
  expect(found.files.map((file) => file.path)).toEqual(listed.files.map((file) => file.path));
});
