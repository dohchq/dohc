import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
import { readLocalStateFrom } from "./workspaceLocalState";

interface Device {
  daemon: LiveDaemonCapture;
  root: string;
  reopen(): Promise<void>;
}

const read = (device: Device, path: string) =>
  readFile(join(device.root, path)).catch(() => undefined);
const write = (device: Device, path: string, contents: string | Buffer) =>
  writeAndCapture(device.daemon, device.root, path, contents);

async function send(from: Device, to: Device) {
  await from.daemon.reconcileCapture();
  await from.daemon.capture.flush();
  await pushUntilDrained(from.daemon.relay);
  await pullCaptured(to.daemon.relay, to.daemon.capture);
}

async function deletions({ daemon }: Device): Promise<string[]> {
  const { moments } = await daemon.capture.listMoments({ limit: 1_000 });
  return moments.filter((moment) => moment.operation === "delete").map((moment) => moment.path);
}

/** Two computers in sync, where `here` saved `files`. */
async function twoDevices(
  files: Record<string, Buffer>,
  work: (here: Device, there: Device) => Promise<void>,
) {
  const workspaceId = `grown-${randomUUID()}`;
  const relayRoot = await createTestScratch("dohc-grown-relay-");
  const server = await spawnSyncRelay({
    dbPath: join(relayRoot, "relay", "relay.sqlite"),
    compiledMain: compiledRelayMain,
  });
  const relay = { baseUrl: server.baseUrl, token: `test:${workspaceId}` };
  const devices: Device[] = [];
  const device = async (first: typeof openLiveDaemonCapture): Promise<Device> => {
    const root = await createTestScratch("dohc-grown-");
    const opened: Device = {
      root,
      daemon: await first({ workspaceId, rootPath: root, relay }),
      async reopen() {
        await opened.daemon.close();
        opened.daemon = await openLiveDaemonCapture({ workspaceId, rootPath: root, relay });
      },
    };
    devices.push(opened);
    return opened;
  };
  try {
    const here = await device(openLiveDaemonCapture);
    await here.daemon.relay.claim();
    await here.daemon.chats.ensureGeneralChannel({ workspaceId });
    for (const [path, contents] of Object.entries(files)) await write(here, path, contents);
    await pushUntilDrained(here.daemon.relay);
    const there = await device(openJoinedDaemonCapture);
    await pullCaptured(there.daemon.relay, there.daemon.capture);
    await work(here, there);
  } finally {
    await Promise.allSettled(devices.map((opened) => opened.daemon.close()));
    await server.stop();
  }
}

afterEach(() => readLocalStateFrom(null));

const LARGE = 11 * 1024 * 1024;
const small = { "film.bin": Buffer.alloc(64, 0xff), "log.txt": Buffer.from("short\n") };
const grown = { "film.bin": Buffer.alloc(LARGE, 0xfe), "log.txt": Buffer.alloc(LARGE, "a") };
const paths = ["film.bin", "log.txt"] as const;

describe.skipIf(engine.missing)("a synced file that grows too large to sync", () => {
  it("keeps its older version on the other computer until it is small again or deleted", async () => {
    await twoDevices(small, async (here, there) => {
      for (const path of paths) await writeFile(join(here.root, path), grown[path]);
      await send(here, there);
      for (const path of paths) expect(await read(there, path), path).toEqual(small[path]);
      expect(await deletions(here)).toEqual([]);

      await here.reopen();
      await send(here, there);
      for (const path of paths) expect(await read(there, path), path).toEqual(small[path]);
      expect(await deletions(here)).toEqual([]);

      await rename(join(here.root, "film.bin"), join(here.root, "clip.bin"));
      await write(here, "log.txt", "small again\n");
      await send(here, there);
      expect(await read(there, "log.txt")).toEqual(Buffer.from("small again\n"));
      expect(await read(there, "clip.bin")).toEqual(small["film.bin"]);
      expect(await read(there, "film.bin")).toBeUndefined();

      await rm(join(here.root, "clip.bin"));
      await send(here, there);
      expect(await deletions(here)).toEqual(["clip.bin"]);
      expect(await read(there, "clip.bin")).toBeUndefined();
    });
  }, 180_000);

  it("is kept as a copy when the other computer edits the older version", async () => {
    await twoDevices(small, async (here, there) => {
      // The computer that received the files is where they grow.
      readLocalStateFrom(there.daemon.sessions);
      for (const path of paths) await writeFile(join(there.root, path), grown[path]);
      await send(there, here);
      for (const path of paths) expect(await read(here, path), path).toEqual(small[path]);

      for (const path of paths) await write(here, path, `edited ${path}\n`);
      await send(here, there);
      await send(there, here);
      for (const [path, copy] of [
        ["film.bin", "film (kept copy).bin"],
        ["log.txt", "log (kept copy).txt"],
      ] as const) {
        const edited = Buffer.from(`edited ${path}\n`);
        expect(await read(here, path), path).toEqual(edited);
        expect(await read(there, path), path).toEqual(edited);
        // Compared as a boolean: printing 11 MB on failure takes minutes.
        expect((await read(there, copy))?.equals(grown[path]), copy).toBe(true);
      }
      expect(await deletions(there)).toEqual([]);
    });
  }, 180_000);
});
