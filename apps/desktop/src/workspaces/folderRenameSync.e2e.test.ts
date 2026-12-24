import { randomUUID } from "node:crypto";
import { access, mkdir, readdir, rename as renameOnDisk } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { spawnSyncRelay } from "../../e2e/helpers/syncRelay";
import { createTestScratch } from "./testTemp";
import {
  compiledRelayMain,
  engine,
  openJoinedDaemonCapture,
  openLiveDaemonCapture,
  pullCaptured,
  pushUntilDrained,
  writeAndCapture,
  type LiveDaemonCapture,
} from "./twoDaemonSync.fixture";
import { moveWorkspacePathByHand, prepareMoveWorkspacePathAs } from "./workspaceFileMoves";

interface Device {
  daemon: LiveDaemonCapture;
  root: string;
}

const noTrash = async () => {
  throw new Error("This test trashes nothing.");
};

async function onDisk(root: string, below = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(join(root, below), { withFileTypes: true })) {
    if (!below && entry.name.startsWith(".")) continue;
    const path = `${below}${entry.name}`;
    if (entry.isDirectory()) found.push(...(await onDisk(root, `${path}/`)));
    else found.push(path);
  }
  return found.sort();
}

function inHistory({ daemon }: Device): Promise<Record<string, string>> {
  const { workspaceId } = daemon.workspace;
  return daemon.sessions.run(daemon.workspace, async ({ client, workspace }) => {
    const heads = await new VersionedLiveAdapter(client, workspace, {
      workspaceId,
    }).listTextFileMetadata({ workspaceId, versionId: "main" });
    return Object.fromEntries(heads.map((head) => [head.path, head.objectId]));
  });
}

const operationOn = ({ daemon, root }: Device) => ({
  workspace: { ...daemon.workspace, rootPath: root, readOnly: false, shareView: undefined },
  state: {},
  signal: new AbortController().signal,
  assertCurrent() {},
});

const optionsFor = ({ daemon }: Device) => ({
  capture: daemon.capture,
  requestId: randomUUID(),
  trashItem: noTrash,
  markDeleted: () => undefined,
});

const renameByHand = (device: Device, fromPath: string, toPath: string) =>
  moveWorkspacePathByHand(
    operationOn(device),
    { fromPath, toPath },
    { kind: "human", humanId: "local-person" },
    optionsFor(device),
  );

async function renameByAgent(device: Device, fromPath: string, toPath: string) {
  const finish = await prepareMoveWorkspacePathAs(
    operationOn(device),
    { fromPath, toPath },
    { kind: "agent", agentId: "agent", onBehalfOf: "local-person" },
    optionsFor(device),
  );
  expect(await finish()).toMatchObject({ ok: true });
}

/** Rename it in Explorer, Finder or a terminal. */
async function renameOutside(device: Device, fromPath: string, toPath: string) {
  await renameOnDisk(join(device.root, fromPath), join(device.root, toPath));
  await device.daemon.reconcileCapture();
  const recorded = async () =>
    Object.keys(await inHistory(device)).every((path) => path.startsWith(`${toPath}/`));
  await expect.poll(recorded, { timeout: 20_000 }).toBe(true);
}

/** Whether the disk takes `docs` and `Docs` for one folder, as Windows and macOS do. */
async function diskIgnoresCase() {
  const root = await createTestScratch("dohc-folder-rename-probe-");
  await mkdir(join(root, "docs"));
  return access(join(root, "Docs")).then(
    () => true,
    () => false,
  );
}

async function sync(first: Device, second: Device) {
  for (let round = 0; round < 2; round += 1) {
    for (const [from, to] of [
      [first, second],
      [second, first],
    ] as const) {
      await pushUntilDrained(from.daemon.relay);
      await pullCaptured(to.daemon.relay, to.daemon.capture);
    }
  }
}

async function twoDevices(work: (here: Device, there: Device) => Promise<void>) {
  const workspaceId = `folder-rename-${randomUUID()}`;
  const relayRoot = await createTestScratch("dohc-folder-rename-relay-");
  const roots = [
    await createTestScratch("dohc-folder-rename-here-"),
    await createTestScratch("dohc-folder-rename-there-"),
  ] as const;
  const server = await spawnSyncRelay({
    dbPath: join(relayRoot, "relay", "relay.sqlite"),
    compiledMain: compiledRelayMain,
  });
  const relay = { baseUrl: server.baseUrl, token: `test:${workspaceId}` };
  const open: LiveDaemonCapture[] = [];
  try {
    const here = await openLiveDaemonCapture({ workspaceId, rootPath: roots[0], relay });
    open.push(here);
    await here.relay.claim();
    await here.chats.ensureGeneralChannel({ workspaceId });
    for (const file of ["a.md", "b.md", "sub/c.md"])
      await writeAndCapture(here, roots[0], `docs/${file}`, `${file}\n`);
    await pushUntilDrained(here.relay);
    const there = await openJoinedDaemonCapture({ workspaceId, rootPath: roots[1], relay });
    open.push(there);
    await pullCaptured(there.relay, there.capture);
    await work({ daemon: here, root: roots[0] }, { daemon: there, root: roots[1] });
  } finally {
    await Promise.allSettled(open.map((daemon) => daemon.close()));
    await server.stop();
  }
}

const renamed = (files: Record<string, string>, name: string) =>
  Object.fromEntries(
    Object.entries(files).map(([path, id]) => [path.replace(/^docs\//u, `${name}/`), id]),
  );

describe.skipIf(engine.missing)("a folder renamed only in case on one of two devices", () => {
  it.for([
    ["by hand", renameByHand],
    ["by an agent", renameByAgent],
    ["outside dohc", renameOutside],
  ] as const)(
    "has its new name in History and on both disks after a rename %s",
    async ([, rename], { skip }) => {
      // Elsewhere an outside rename deletes the old files and adds new ones.
      if (rename === renameOutside && !(await diskIgnoresCase()))
        skip("this disk tells the two names apart");
      await twoDevices(async (here, there) => {
        const before = await inHistory(here);
        expect(Object.keys(before).sort()).toEqual(["docs/a.md", "docs/b.md", "docs/sub/c.md"]);
        // Each device can rename it.
        for (const [from, to, device, other] of [
          ["docs", "Docs", here, there],
          ["Docs", "DOCS", there, here],
        ] as const) {
          await rename(device, from, to);
          await sync(device, other);
          const after = renamed(before, to);
          for (const each of [here, there]) {
            expect(await inHistory(each)).toEqual(after);
            expect(await onDisk(each.root)).toEqual(Object.keys(after).sort());
          }
        }
      });
    },
    90_000,
  );
});
