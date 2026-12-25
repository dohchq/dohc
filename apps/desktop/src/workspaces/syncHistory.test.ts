import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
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
