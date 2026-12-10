import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { normalizeAbsolutePath } from "@dohc/workspace-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_RETAINED_SKIPPED_OPS,
  createRegistryStore,
  mergeShareSkippedOps,
} from "./registryStore";
import { hasUnacknowledgedShareSkips } from "../renderer/shareSkipNotice";
import { canonicalWorkspaceRoot } from "./createWorkspaceFolder";
import { createTestScratch } from "./testTemp";
import { caseFoldDisk } from "../testing/caseFoldDisk";
import { folderIdentitySync } from "./workspaceRootIdentity";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    closeSync: vi.fn(actual.closeSync),
    fsyncSync: vi.fn(actual.fsyncSync),
    openSync: vi.fn(actual.openSync),
    readFileSync: vi.fn(actual.readFileSync),
    renameSync: vi.fn(actual.renameSync),
    unlinkSync: vi.fn(actual.unlinkSync),
    writeFileSync: vi.fn(actual.writeFileSync),
  };
});

let store: ReturnType<typeof createRegistryStore>;
let registryPath: string;

const personal = {
  workspaceId: "ws-1",
  rootPath: "/home/sam/dohc/personal",
  kind: "personal" as const,
  mode: "local-first" as const,
};

beforeEach(async () => {
  vi.mocked(closeSync).mockClear();
  vi.mocked(fsyncSync).mockClear();
  vi.mocked(openSync).mockClear();
  vi.mocked(readFileSync).mockClear();
  vi.mocked(renameSync).mockClear();
  vi.mocked(unlinkSync).mockClear();
  vi.mocked(writeFileSync).mockClear();
  const dir = await createTestScratch("dohc-registry-");
  registryPath = join(dir, "workspaces.json");
  store = createRegistryStore(registryPath);
});

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  if (!descriptor) throw new Error("process.platform has no property descriptor");
  Object.defineProperty(process, "platform", { ...descriptor, value: platform });
  try {
    return run();
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
}

describe("received share reconciliation", () => {
  it("persists the reconciled entry and reports whether it changed", () => {
    store.register({
      ...personal,
      sharedChannels: [
        {
          shareId: "gone",
          channelWireId: "wire",
          access: "read-only",
          granterEmail: null,
          relayUrl: "https://relay.test",
          recipientUserId: "me",
          ended: true,
        },
      ],
    });
    expect(store.reconcileRecipientShares("ws-1", () => null)).toBe(false);
    expect(
      store.reconcileRecipientShares("ws-1", (entry) => ({
        ...entry,
        sharedChannels: entry.sharedChannels!.map(({ ended: _ended, ...row }) => row),
        confirmedRemovedShares: [{ shareId: "other", removedAtMs: 5 }],
      })),
    ).toBe(true);
    const reread = createRegistryStore(registryPath).find("ws-1");
    expect(reread?.sharedChannels?.[0]?.ended).toBeUndefined();
    expect(reread?.confirmedRemovedShares).toEqual([{ shareId: "other", removedAtMs: 5 }]);
    expect(() => store.reconcileRecipientShares("missing", () => null)).toThrow(
      "This workspace is not open. Open it again.",
    );
  });
});

describe("share roster", () => {
  const grant = (grantId: string) => ({
    shareId: "share",
    generation: 1,
    status: "active" as const,
    granterUserId: "owner",
    granterEmail: null,
    subjectName: null,
    sharerName: null,
    grantId,
    recipientUserId: "u-ana",
    recipientEmail: "ana@dohc.test",
    selector: { paths: ["Trip"], versionId: null },
    access: "edit" as const,
  });

  it("raises the version only when the listing changes, and survives a reopen", () => {
    store.register(personal);
    store.setShareRoster(
      "ws-1",
      { grants: [grant("g-1")], links: [], formerGrants: [], endedGrants: [] },
      false,
    );
    expect(store.find("ws-1")?.shareRoster).toMatchObject({
      version: 1,
      grants: [grant("g-1")],
      links: [],
      formerGrants: [],
      endedGrants: [],
    });

    vi.mocked(renameSync).mockClear();
    store.setShareRoster(
      "ws-1",
      { grants: [grant("g-1")], links: [], formerGrants: [], endedGrants: [] },
      false,
    );
    expect(renameSync, "an unchanged listing rewrote the registry").not.toHaveBeenCalled();

    store.setShareRoster("ws-1", { grants: null, problem: { kind: "damaged-link" } }, false);
    store.setShareRoster("ws-1", { grants: null, problem: { kind: "damaged-link" } }, true);
    expect(store.find("ws-1")?.shareRoster).toMatchObject({
      version: 2,
      grants: null,
      problem: { kind: "damaged-link" },
      pulledAfter: true,
    });
    store.setShareRoster(
      "ws-1",
      { grants: [grant("g-1"), grant("g-2")], links: [], formerGrants: [], endedGrants: [] },
      false,
    );
    expect(store.find("ws-1")?.shareRoster).toMatchObject({
      version: 3,
      grants: [grant("g-1"), grant("g-2")],
      links: [],
      formerGrants: [],
      endedGrants: [],
    });
    expect(createRegistryStore(registryPath).find("ws-1")?.shareRoster?.version).toBe(3);
  });
});

describe("share skip records", () => {
  const op = (originSeq: number) => ({
    originId: "origin-granter",
    originSeq,
    opKind: "moment.append",
    code: "share-boundary-violation",
    detail: `refused ${originSeq}`,
    atMs: 1000 + originSeq,
  });

  // A page is re-fetched whenever a refresh crashes before its cursor commit,
  // or a later page fails and the pull is retried. The same skipped op must
  // not stack up in the record, or the count the banner shows drifts away
  // from what actually happened.
  // The engine aggregates every blob one op refused into a single record,
  // because this store's only duplicate test is the origin coordinate and every
  // blob in an op shares it (`record_refused_blobs`, `relay.rs`). One refusal
  // per blob would arrive here as several records with the same coordinate, and
  // this merge would keep the first and drop the rest UNCOUNTED — a shared
  // version losing two files while the notice reported one, with the cursor
  // already committed past both.
  it("keeps every file a single op refused, across the refetch that follows a restart", () => {
    const twoRefusedSnapshots = {
      originId: "origin-granter",
      originSeq: 0,
      opKind: "version.create",
      code: "share-blob-over-ceiling",
      detail:
        "2 files in this operation were not applied: " +
        "shared blob exceeds MAX_CAPTURE_BINARY_FILE_BYTES: " +
        "limit 5242880 bytes, observed 5242881 bytes — docs/first.bin; " +
        "shared blob exceeds MAX_CAPTURE_BINARY_FILE_BYTES: " +
        "limit 5242880 bytes, observed 5242882 bytes — docs/second.bin",
      atMs: 1000,
    };
    const recorded = mergeShareSkippedOps(undefined, [twoRefusedSnapshots]);
    const afterRestart = mergeShareSkippedOps(recorded, [twoRefusedSnapshots]);

    expect(afterRestart.ops).toHaveLength(1);
    expect(afterRestart.more).toBe(0);
    expect(
      afterRestart.ops[0]?.detail,
      "the record loses a refused file, or its count, or its measurements",
    ).toContain("2 files in this operation were not applied");
    for (const path of ["docs/first.bin", "docs/second.bin"]) {
      expect(afterRestart.ops[0]?.detail, `${path} vanished from the durable record`).toContain(
        path,
      );
    }
  });

  // The relay chooses how many ops it serves; this registry is a local file
  // the app rewrites on every workspace change. So the list is retained up to
  // the cap and the rest are counted.
  it("retains up to the cap and counts the rest", () => {
    const many = Array.from({ length: MAX_RETAINED_SKIPPED_OPS + 5 }, (_, index) => op(index));
    const merged = mergeShareSkippedOps(undefined, many);
    expect(merged.ops).toHaveLength(MAX_RETAINED_SKIPPED_OPS);
    expect(
      merged.more,
      "an unbounded list lets a misbehaving relay grow the registry file without limit",
    ).toBe(5);
    expect(mergeShareSkippedOps(merged, [op(999)]).more).toBe(6);
  });
});

describe("registry store", () => {
  it("supports multiple attached folders", () => {
    store.register(personal);
    store.register({
      workspaceId: "ws-2",
      rootPath: "/mnt/data/research",
      kind: "personal",
      mode: "local-first",
    });
    expect(store.list()).toHaveLength(2);
  });

  it("rejects a second root carrying an already-registered workspace identity", () => {
    store.register(personal);
    expect(() => store.register({ ...personal, rootPath: "/home/sam/dohc/personal-copy" })).toThrow(
      /identity .* already attached|already attached .* identity/i,
    );
  });

  describe("on a Linux folder that ignores capitals", () => {
    const disk = caseFoldDisk(
      {
        "/home/sam/fold/Notes/a.md": "file",
        "/home/sam/fold/Copy/a.md": "file",
        "/srv/Notes/a.md": "file",
        "/srv/notes/a.md": "file",
      },
      { foldsCase: (folder) => folder.startsWith("/home/sam/fold") },
    );
    const linuxStore = () =>
      createRegistryStore(registryPath, {
        folderIdentity: (rootPath) => folderIdentitySync(rootPath, disk.stat),
      });
    const entry = (workspaceId: string, rootPath: string) => ({
      ...personal,
      workspaceId,
      rootPath,
    });

    it("refuses the same folder under other capitals, even under another workspace id", () => {
      const linux = linuxStore();
      linux.register(entry("ws-1", "/home/sam/fold/Notes"));
      expect(() => linux.register(entry("ws-2", "/home/sam/fold/notes"))).toThrow(
        "Folder is already attached: /home/sam/fold/Notes",
      );
      expect(() => linux.register(entry("ws-1", "/home/sam/fold/NOTES"))).toThrow(
        "Folder is already attached: /home/sam/fold/Notes",
      );
      expect(linux.list().map((w) => w.workspaceId)).toEqual(["ws-1"]);
    });
  });

  it("reads an entry saved through a link under its folder's real path, and keeps a missing folder's path", async () => {
    const real = await createTestScratch("dohc-registry-real-");
    const link = join(dirname(registryPath), "linked");
    await symlink(real, link, process.platform === "win32" ? "junction" : "dir");
    const missing = normalizeAbsolutePath(join(dirname(registryPath), "gone"));
    await writeFile(
      registryPath,
      JSON.stringify({
        version: 1,
        workspaces: [
          { ...personal, rootPath: normalizeAbsolutePath(link) },
          { ...personal, workspaceId: "ws-gone", rootPath: missing },
        ],
      }),
    );

    const reopened = createRegistryStore(registryPath);
    expect(reopened.list().map((entry) => entry.rootPath)).toEqual([
      canonicalWorkspaceRoot(real),
      missing,
    ]);
    expect(() =>
      reopened.register({
        ...personal,
        workspaceId: "ws-real",
        rootPath: canonicalWorkspaceRoot(real),
      }),
    ).toThrow(/already attached/i);
    reopened.markOpened("ws-1", 5);
    const saved = JSON.parse(await readFile(registryPath, "utf8")) as {
      workspaces: Array<{ rootPath: string }>;
    };
    expect(saved.workspaces.map((entry) => entry.rootPath)).toEqual([
      canonicalWorkspaceRoot(real),
      missing,
    ]);
  });

  it("keeps the cloud binding truthful when its atomic rename fails", () => {
    const original = {
      serverUrl: "https://cloud.dohc.example",
      ownerUserId: "user-original",
    };
    const replacement = {
      serverUrl: "https://other.dohc.example",
      ownerUserId: "user-replacement",
    };
    store.register(personal);
    store.setRemote(personal.workspaceId, original);
    const renameFailure = new Error("atomic rename refused");
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw renameFailure;
    });

    expect(() => store.setRemote(personal.workspaceId, replacement)).toThrow(renameFailure);

    expect(
      store.find(personal.workspaceId)?.remote,
      "a failed write publishes the replacement to the live cache",
    ).toEqual(original);
    expect(
      createRegistryStore(registryPath).find(personal.workspaceId)?.remote,
      "the atomic rename failure must leave the durable registry unchanged",
    ).toEqual(original);
  });

  // The cache may only show a warning hidden once the same change reached
  // disk. Mutating first and writing after leaves this process quiet while
  // the file still holds the record — and the warning comes back at the next
  // restart, which is the opposite of what the click said.
  it("leaves the acknowledgement unapplied when the registry write fails", async () => {
    store.register(personal);
    store.setShareView(personal.workspaceId, {
      shareId: "share-1",
      granterEmail: "granter@dohc.test",
      genericChatWritable: false,
      grantedSelector: { paths: ["docs"], versionId: null, access: "view" },
      skippedOps: mergeShareSkippedOps(undefined, [
        {
          originId: "origin-granter",
          originSeq: 4,
          opKind: "moment.append",
          code: "share-boundary-violation",
          detail: "refused 4",
          atMs: 1000,
        },
      ]),
    });
    const before = store.list()[0]?.shareView?.skippedOps;
    expect(hasUnacknowledgedShareSkips(before)).toBe(true);

    // A full disk, modelled: the rename onto the registry path cannot
    // succeed. Reads keep working from the cache, exactly as they would.
    await rm(registryPath);
    await mkdir(registryPath);

    expect(() =>
      store.acknowledgeShareSkips(personal.workspaceId, undefined, before?.generation ?? 0),
    ).toThrow();

    expect(
      hasUnacknowledgedShareSkips(store.list()[0]?.shareView?.skippedOps),
      "mutating the cache before the write hides the warning in this process while disk still holds it",
    ).toBe(true);
  });

  it("refuses to wipe a future-version registry", async () => {
    await writeFile(registryPath, JSON.stringify({ version: 2, workspaces: [personal] }));
    const future = createRegistryStore(registryPath);
    expect(() => future.list()).toThrow(/newer than supported|refusing to overwrite/i);
  });

  it("flushes the temp file and parent directory before publishing the cache", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    let registryDuringDirectorySync: ReturnType<typeof store.list> | undefined;
    vi.mocked(fsyncSync)
      .mockImplementationOnce((fd) => actual.fsyncSync(fd))
      .mockImplementationOnce(() => {
        registryDuringDirectorySync = store.list();
      });

    withPlatform("linux", () => store.register(personal));

    expect(writeFileSync).toHaveBeenCalledWith(expect.any(Number), expect.any(Buffer));
    expect(openSync).toHaveBeenNthCalledWith(1, expect.stringContaining(".tmp-"), "w");
    expect(openSync).toHaveBeenNthCalledWith(2, join(registryPath, ".."), "r");
    expect(fsyncSync).toHaveBeenCalledTimes(2);
    expect(closeSync).toHaveBeenCalledTimes(2);
    expect(registryDuringDirectorySync).toEqual([]);
    expect(store.list()).toEqual([personal]);

    const tempOpenOrder = vi.mocked(openSync).mock.invocationCallOrder[0];
    const writeOrder = vi.mocked(writeFileSync).mock.invocationCallOrder[0];
    const fileSyncOrder = vi.mocked(fsyncSync).mock.invocationCallOrder[0];
    const fileCloseOrder = vi.mocked(closeSync).mock.invocationCallOrder[0];
    const renameOrder = vi.mocked(renameSync).mock.invocationCallOrder[0];
    const directoryOpenOrder = vi.mocked(openSync).mock.invocationCallOrder[1];
    const directorySyncOrder = vi.mocked(fsyncSync).mock.invocationCallOrder[1];
    expect(tempOpenOrder).toBeLessThan(writeOrder ?? 0);
    expect(writeOrder).toBeLessThan(fileSyncOrder ?? 0);
    expect(fileSyncOrder).toBeLessThan(fileCloseOrder ?? 0);
    expect(fileCloseOrder).toBeLessThan(renameOrder ?? 0);
    expect(renameOrder).toBeLessThan(directoryOpenOrder ?? 0);
    expect(directoryOpenOrder).toBeLessThan(directorySyncOrder ?? 0);
  });

  it("refuses to overwrite a corrupt registry instead of collapsing it to empty", async () => {
    await writeFile(registryPath, "{ this is not json");
    const corrupt = createRegistryStore(registryPath);
    expect(() => corrupt.list()).toThrow(/corrupt|refusing to overwrite/i);
  });
});
