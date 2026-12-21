import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRegistryStore, mergeShareSkippedOps } from "./registryStore";
import { createTestScratch } from "./testTemp";
import { caseFoldDisk } from "../testing/caseFoldDisk";
import { folderIdentitySync } from "./workspaceRootIdentity";
import { pendingJoinFor } from "./cloudSyncedHomes";
import { workspaceSummaryFor } from "./workspaceSummaryProjection";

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

it("persists an unfinished join across restarts without exposing recovery details in the workspace list", () => {
  const recovery = {
    sessionKey: "https://account.test#https://relay.test#owner",
    folder: "1:2",
    identity: { replicationEpoch: "epoch", streamIdentity: "stream" },
  };
  store.register({
    ...personal,
    joinedCopy: true,
    joinBootstrapPending: true,
    joinRecovery: recovery,
  });
  const restarted = createRegistryStore(registryPath);
  const unfinished = restarted.find(personal.workspaceId)!;
  expect(pendingJoinFor(unfinished, recovery.sessionKey)).toEqual(recovery);
  expect(
    pendingJoinFor(unfinished, "https://account.test#https://elsewhere.test#owner"),
  ).toBeUndefined();
  expect(
    pendingJoinFor(unfinished, "https://account.test#https://relay.test#other"),
  ).toBeUndefined();
  expect(workspaceSummaryFor(unfinished)).toEqual({ ...personal, joinBootstrapPending: true });
  restarted.completeJoinBootstrap(personal.workspaceId);
  const complete = createRegistryStore(registryPath).find(personal.workspaceId)!;
  expect(complete.joinedCopy).toBe(true);
  expect(complete).not.toHaveProperty("joinBootstrapPending");
  expect(complete).not.toHaveProperty("joinRecovery");
  expect(workspaceSummaryFor(complete)).toEqual(personal);
});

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
});

describe("registry store", () => {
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

  it("refuses to wipe a future-version registry", async () => {
    await writeFile(registryPath, JSON.stringify({ version: 2, workspaces: [personal] }));
    const future = createRegistryStore(registryPath);
    expect(() => future.list()).toThrow(/newer than supported|refusing to overwrite/i);
  });

  it("refuses to overwrite a corrupt registry instead of collapsing it to empty", async () => {
    await writeFile(registryPath, "{ this is not json");
    const corrupt = createRegistryStore(registryPath);
    expect(() => corrupt.list()).toThrow(/corrupt|refusing to overwrite/i);
  });
});
