import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  deletedPaths,
  privateOriginals,
  engine,
  pullCaptured,
  pushUntilDrained,
  twoDevices,
  writeAndCapture,
  type Device,
} from "./twoDaemonSync.fixture";
import { readLocalStateFrom } from "./workspaceLocalState";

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

/** Two computers in sync, where `here` saved `files`. */
const twoInSync = (
  files: Record<string, Buffer>,
  work: (here: Device, there: Device) => Promise<void>,
) =>
  twoDevices({
    seed: async (here) => {
      for (const [path, contents] of Object.entries(files)) await write(here, path, contents);
    },
    work: async (here, there) => {
      await pullCaptured(there.daemon.relay, there.daemon.capture);
      await work(here, there);
    },
  });

afterEach(() => readLocalStateFrom(null));

async function expectGrown(there: Device, copy: string, bytes: Buffer) {
  if (process.platform === "win32") {
    expect(await read(there, copy)).toBeUndefined();
    expect(
      (await privateOriginals(there)).some((file) => file.equals(bytes)),
      copy,
    ).toBe(true);
  } else expect((await read(there, copy))?.equals(bytes), copy).toBe(true);
}

const LARGE = 11 * 1024 * 1024;
const small = { "film.bin": Buffer.alloc(64, 0xff), "log.txt": Buffer.from("short\n") };
const grown = { "film.bin": Buffer.alloc(LARGE, 0xfe), "log.txt": Buffer.alloc(LARGE, "a") };
const paths = ["film.bin", "log.txt"] as const;

describe.skipIf(engine.missing)("a synced file that grows too large to sync", () => {
  it("keeps its older version on the other computer until it is small again or deleted", async () => {
    await twoInSync(small, async (here, there) => {
      for (const path of paths) await writeFile(join(here.root, path), grown[path]);
      await send(here, there);
      for (const path of paths) expect(await read(there, path), path).toEqual(small[path]);
      expect(await deletedPaths(here)).toEqual([]);

      await here.reopen();
      await send(here, there);
      for (const path of paths) expect(await read(there, path), path).toEqual(small[path]);
      expect(await deletedPaths(here)).toEqual([]);

      await rename(join(here.root, "film.bin"), join(here.root, "clip.bin"));
      await write(here, "log.txt", "small again\n");
      await send(here, there);
      expect(await read(there, "log.txt")).toEqual(Buffer.from("small again\n"));
      expect(await read(there, "clip.bin")).toEqual(small["film.bin"]);
      expect(await read(there, "film.bin")).toBeUndefined();

      await rm(join(here.root, "clip.bin"));
      await send(here, there);
      expect(await deletedPaths(here)).toEqual(["clip.bin"]);
      expect(await read(there, "clip.bin")).toBeUndefined();
    });
  }, 180_000);

  it("keeps grown files when the other computer removes them", async () => {
    await twoInSync(small, async (here, there) => {
      readLocalStateFrom(there.daemon.sessions);
      for (const path of paths) {
        await writeFile(join(there.root, path), grown[path]);
        await rm(join(here.root, path));
      }
      await send(here, there);
      for (const path of paths) {
        expect(await read(there, path)).toBeUndefined();
        const saved = path.replace(".", " (kept copy).");
        await expectGrown(there, saved, grown[path]);
      }
    });
  }, 180000);

  it("is kept as a copy when the other computer edits the older version", async () => {
    await twoInSync(small, async (here, there) => {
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
        await expectGrown(there, copy, grown[path]);
      }
      expect(await deletedPaths(there)).toEqual([]);
    });
  }, 180_000);
});
