import { createHash } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as outside from "./outsideWriteCopies";
import { IncomingFileChangedError } from "./syncFailureWords";
import {
  engine,
  pullCaptured,
  pushUntilDrained,
  twoDevices,
  writeAndCapture,
  type Device,
} from "./twoDaemonSync.fixture";
import { waitForCapturedContents } from "./waitForPathMoments";
import { readLocalStateFrom } from "./workspaceLocalState";

const path = "photo.png";
const picture = (last: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, last]);
const base = picture(1);
const remote = picture(2);
const local = picture(3);
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function pull({ daemon }: Device) {
  readLocalStateFrom(daemon.sessions);
  return pullCaptured(daemon.relay, daemon.capture);
}

// Finish a real save in the gap between inspecting the file and placing the
// incoming change. Only the timing is controlled, including across a reopen.
function onNextCheck() {
  const create = outside.outsideWriteCopies;
  type Check = ReturnType<typeof create>["beforeWrite"];
  let next: ((check: () => ReturnType<Check>) => ReturnType<Check>) | undefined;
  vi.spyOn(outside, "outsideWriteCopies").mockImplementation((workspace) => {
    const copies = create(workspace);
    const check = copies.beforeWrite;
    copies.beforeWrite = (...args) => {
      if (!next || args[0] !== path) return check(...args);
      const run = next;
      next = undefined;
      return run(() => check(...args));
    };
    return copies;
  });
  return (run: NonNullable<typeof next>) => {
    next = run;
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  readLocalStateFrom(null);
});

describe.skipIf(engine.missing)("saves during an incoming file change", () => {
  const seed = (here: Device) => writeAndCapture(here.daemon, here.root, path, base);

  it("captures a file recreated after finding the incoming delete already satisfied", async () => {
    const interrupt = onNextCheck();
    await twoDevices({
      seed,
      work: async (here, there) => {
        await pull(there);
        const file = join(there.root, path);
        expect(await readFile(file)).toEqual(base);
        await unlink(join(here.root, path));
        await here.daemon.reconcileCapture();
        await here.daemon.capture.flush();
        expect((await pushUntilDrained(here.daemon.relay)).pushed).toBeGreaterThan(0);
        interrupt(async (check) => {
          await unlink(file);
          const result = await check();
          expect(result).toMatchObject({ kept: false, useHead: true, diskSha256: null });
          await writeFile(file, local, { flag: "wx" });
          return result;
        });
        await pull(there);
        expect(await readFile(file)).toEqual(local);
        await waitForCapturedContents(there.daemon.capture, path, local, 3);
        await there.reopen();
        expect(await readFile(file)).toEqual(local);
        expect((await pushUntilDrained(there.daemon.relay)).pushed).toBeGreaterThan(0);
        await pull(here);
        expect(await readFile(join(here.root, path))).toEqual(local);
      },
    });
  }, 60_000);

  it("keeps both binary versions and replays the interrupted page after reopening", async () => {
    const interrupt = onNextCheck();
    await twoDevices({
      seed,
      work: async (here, there) => {
        await pull(there);
        const file = join(there.root, path);
        expect(await readFile(file)).toEqual(base);
        await writeAndCapture(here.daemon, here.root, path, remote);
        await pushUntilDrained(here.daemon.relay);
        interrupt(async (check) => {
          const result = await check();
          expect(result).toMatchObject({ kept: false, useHead: true, diskSha256: hash(base) });
          await writeFile(file, local);
          return result;
        });
        const failed = pull(there);
        await expect(failed).rejects.toBeInstanceOf(IncomingFileChangedError);
        await expect(failed).rejects.toThrow(/photo\.png/);
        await expect(failed).rejects.toMatchObject({
          cause: { code: "conflict-stale-target", cause: { message: "conflict-stale-target" } },
        });
        expect(await readFile(file)).toEqual(local);
        await there.reopen();
        expect(await readFile(file)).toEqual(local);
        await waitForCapturedContents(there.daemon.capture, path, remote, 2);
        expect(await pull(there)).toMatchObject({ fetched: 1, skipped: 1, applied: 0 });
        const kept = "photo (kept copy).png";
        expect((await there.daemon.capture.listKeptCopies()).outsideWriteCopies).toEqual([
          [path, kept, expect.any(String)],
        ]);
        expect(await readFile(join(there.root, kept))).toEqual(local);
        expect(await readFile(file)).toEqual(remote);
        expect((await pull(there)).fetched).toBe(0);
        await there.reopen();
        expect(await readFile(join(there.root, kept))).toEqual(local);
        expect(await readFile(file)).toEqual(remote);
        await there.daemon.reconcileCapture();
        await there.daemon.capture.flush();
        await pushUntilDrained(there.daemon.relay);
        await pull(here);
        expect(await readFile(join(here.root, path))).toEqual(remote);
        expect(await readFile(join(here.root, kept))).toEqual(local);
      },
    });
  }, 60_000);
});
