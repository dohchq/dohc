import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { RegistryEntry } from "./registryStore";
import {
  provedNeverShared,
  readSyncHistory,
  recordNeverSynced,
  recordReceivedShare,
  recordSynced,
  runSchedulesOn,
  scheduleComputer,
} from "./syncHistory";
import { createTestScratch } from "./testTemp";

const selector = { paths: ["Trip"], versionId: null, access: "view" as const };
const channel = {
  shareId: "s-chat",
  channelWireId: "wire",
  access: "read-write" as const,
  granterEmail: "ana@dohc.test",
  relayUrl: "https://relay.dohc.test",
  recipientUserId: "u-me",
};
const mount = {
  shareId: "s-mount",
  label: "Ana",
  granterEmail: "ana@dohc.test",
  relayUrl: "https://relay.dohc.test",
  grantedSelector: selector,
};
const laptop = { installId: "install-laptop", label: "Laptop" };
const desk = { installId: "install-desk", label: "Desk" };

let root: string;
let entry: RegistryEntry;
const none = async () => 0;
const recordPath = () => join(root, ".dohc", "sync-history.json");

beforeEach(async () => {
  root = await createTestScratch("dohc-sync-history-");
  await mkdir(join(root, ".dohc"));
  entry = { workspaceId: "w-1", rootPath: root, kind: "personal", mode: "local-first" };
});

describe("a workspace proved never shared", () => {
  it("is never one whose record is missing or unreadable", async () => {
    expect(await provedNeverShared(entry, none), "no record").toBe(false);
    const path = join(root, ".dohc", "sync-history.json");
    for (const text of [
      "{",
      "[]",
      '{"version": 2, "synced": false}',
      '{"version": 1}',
      '{"version": 1, "synced": false, "receivedShare": "no"}',
    ]) {
      await writeFile(path, text);
      expect(await provedNeverShared(entry, none), text).toBe(false);
    }
  });

  it("is never one the registry connects to a server or a share, whatever the folder says", async () => {
    await recordNeverSynced(root, laptop);
    const cases: RegistryEntry[] = [
      { ...entry, remote: { serverUrl: "https://server.dohc.test", ownerUserId: "u-me" } },
      {
        ...entry,
        shareView: {
          shareId: "s-view",
          granterEmail: null,
          genericChatWritable: false,
          grantedSelector: selector,
        },
      },
      { ...entry, sharedChannels: [{ ...channel, ended: true }] },
      { ...entry, shareMounts: [mount] },
    ];
    for (const connected of cases)
      expect(await provedNeverShared(connected, none), JSON.stringify(connected)).toBe(false);
  });

  it("reads a record it cannot read as unknown, and only a missing one as absent", async () => {
    const path = join(root, ".dohc", "sync-history.json");
    expect(await readSyncHistory(root)).toBe("absent");
    // A directory where the record should be fails the read with an error other than ENOENT.
    await mkdir(path);
    expect(await readSyncHistory(root)).toBe("unknown");
    await rm(path, { recursive: true });
    await recordNeverSynced(root, laptop);
    const record = await readFile(path, "utf8");
    await writeFile(path, record.slice(0, 10));
    expect(await readSyncHistory(root), "a record cut off mid-write").toBe("unknown");
    await writeFile(path, record);
    // A file where the marks should be fails their read with an error other than ENOENT.
    await writeFile(join(root, ".dohc", "sync-history"), "");
    expect(await readSyncHistory(root), "a mark dohc cannot check may say synced").toBe("unknown");
  });
});

describe("the computer that runs a never-synced workspace's schedules", () => {
  const schedulesPath = () => join(root, ".dohc", "sync-history", "schedules.json");

  it("is the computer that made it, on every computer the folder reaches", async () => {
    await recordNeverSynced(root, laptop);
    expect(await scheduleComputer(root, laptop)).toEqual({ kind: "computer", computer: laptop });
    expect(await scheduleComputer(root, desk)).toEqual({ kind: "computer", computer: laptop });
    expect(await readdir(join(root, ".dohc")), "reading writes nothing").toEqual([
      "sync-history.json",
    ]);
  });

  it("is no computer when the workspace synced, has no history, or its history cannot be read", async () => {
    expect(await scheduleComputer(root, laptop), "no record").toBeNull();
    await writeFile(recordPath(), "{");
    expect(await scheduleComputer(root, laptop), "unreadable").toBeNull();
    expect(await runSchedulesOn(root, laptop)).toBe(false);
    await rm(recordPath());
    await recordNeverSynced(root, laptop);
    await recordSynced(root);
    expect(await scheduleComputer(root, laptop)).toBeNull();
    expect(await runSchedulesOn(root, desk), "the relay chooses instead").toBe(false);
    await expect(readFile(schedulesPath())).rejects.toThrow();
  });
});

describe("a workspace's history stays inside it", () => {
  const linkType = process.platform === "win32" ? "junction" : "dir";

  it("refuses a link at .dohc/sync-history, and writes nothing where it leads", async () => {
    const outside = await createTestScratch("dohc-sync-history-outside-");
    await recordNeverSynced(root, laptop);
    await symlink(outside, join(root, ".dohc", "sync-history"), linkType);
    const refusal =
      "dohc could not record this workspace's sync history. A link is at .dohc/sync-history, which must be a real folder. Remove or rename that link. Then retry.";
    await expect(recordSynced(root)).rejects.toThrow(refusal);
    await expect(recordReceivedShare(root)).rejects.toThrow(refusal);
    expect(await readSyncHistory(root)).toBe("unknown");
    expect(await scheduleComputer(root, laptop)).toBeNull();
    expect(await runSchedulesOn(root, desk)).toBe(false);
    expect(await readdir(outside)).toEqual([]);
  });
});

describe("a mark that a link stands in for", () => {
  it.each(["synced", "received-share"] as const)(
    "counts a link that leads nowhere at %s as there, and refuses to write over it",
    async (name) => {
      await recordNeverSynced(root, laptop);
      await mkdir(join(root, ".dohc", "sync-history"));
      await symlink(join(root, "nowhere"), join(root, ".dohc", "sync-history", name));
      const write = name === "synced" ? recordSynced : recordReceivedShare;
      await expect(write(root)).rejects.toThrow(
        `dohc could not record this workspace's sync history. A link is at .dohc/sync-history/${name}, which must be a file. Remove or rename that link. Then retry.`,
      );
      expect(await provedNeverShared(entry, none), "never proved never shared").toBe(false);
      if (name === "synced") {
        expect(await readSyncHistory(root), "a stale never-synced record cannot undo it").toBe(
          "synced",
        );
        expect(await scheduleComputer(root, laptop), "so no schedules run here").toBeNull();
      }
      expect((await lstat(join(root, ".dohc", "sync-history", name))).isSymbolicLink()).toBe(true);
      await expect(lstat(join(root, "nowhere"))).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
});

describe("a schedules record that names no computer", () => {
  it("never reads or replaces a link to an existing schedules record", async () => {
    await recordNeverSynced(root, laptop);
    await mkdir(join(root, ".dohc", "sync-history"));
    const outside = await createTestScratch("dohc-sync-history-outside-");
    const target = join(outside, "schedules.json");
    const text = JSON.stringify({ version: 1, ...desk });
    await writeFile(target, text);
    const path = join(root, ".dohc", "sync-history", "schedules.json");
    await symlink(target, path);
    const link = await readlink(path);
    expect(await scheduleComputer(root, laptop)).toMatchObject({ kind: "unreadable" });
    await expect(runSchedulesOn(root, laptop)).rejects.toThrow(
      "A link is at .dohc/sync-history/schedules.json",
    );
    expect(await readlink(path)).toBe(link);
    expect(await readFile(target, "utf8")).toBe(text);
  });
});
