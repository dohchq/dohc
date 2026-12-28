import { readdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as outside from "./outsideWriteCopies";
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
function pull({ daemon }: Device) {
  readLocalStateFrom(daemon.sessions);
  return pullCaptured(daemon.relay, daemon.capture);
}
afterEach(() => {
  vi.restoreAllMocks();
  readLocalStateFrom(null);
});

describe.skipIf(engine.missing)("desktop saves while applying a pull", () => {
  it.each([
    ["write", "none"],
    ["delete", "none"],
    ["write", "before placement"],
    ["delete", "before placement"],
    ["write", "before cursor commit"],
    ["delete", "before cursor commit"],
  ])(
    "preserves a completed save during %s, interrupted %s",
    async (operation, interruption) => {
      let save: (() => Promise<void>) | undefined;
      const create = outside.outsideWriteCopies;
      vi.spyOn(outside, "outsideWriteCopies").mockImplementation((workspace) => {
        const copies = create(workspace);
        const check = copies.beforeWrite;
        copies.beforeWrite = async (...args) => {
          const result = await check(...args);
          if (args[0] === path && save) {
            const run = save;
            save = undefined;
            await run();
            if (interruption === "before placement")
              throw new Error("interrupted after inspection");
          }
          return result;
        };
        return copies;
      });
      await twoDevices({
        seed: (here) => writeAndCapture(here.daemon, here.root, path, base),
        work: async (here, there) => {
          await pull(there);
          const file = join(there.root, path);
          expect(await readFile(file)).toEqual(base);
          if (operation === "write") await writeAndCapture(here.daemon, here.root, path, remote);
          else {
            await rm(join(here.root, path));
            await here.daemon.reconcileCapture();
            await here.daemon.capture.flush();
          }
          expect((await pushUntilDrained(here.daemon.relay)).pushed).toBeGreaterThan(0);
          save = () => writeFile(file, local);
          if (interruption === "none") {
            expect((await pull(there)).applied).toBe(1);
          } else {
            const { capture, relay } = there.daemon;
            await expect(
              relay.pull((apply) =>
                capture.runRelaySync((materialize) =>
                  apply(async (paths) => {
                    await materialize(paths);
                    throw new Error("interrupted before cursor commit");
                  }),
                ),
              ),
            ).rejects.toThrow("interrupted");
            await there.reopen();
            expect((await pull(there)).skipped).toBeGreaterThan(0);
          }
          expect(save).toBeUndefined();
          const original = await there.daemon.capture.listKeptCopies();
          // During shutdown the watcher can independently capture a new
          // file at the deleted path. A replay must respect that newer head.
          const captured = interruption === "before placement" && original.keptCopies.length === 0;
          const assertPlaced = async () => {
            if (captured) {
              expect(await readFile(file)).toEqual(local);
              await waitForCapturedContents(there.daemon.capture, path, local, 3);
            } else if (operation === "write") expect(await readFile(file)).toEqual(remote);
            else await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
          };
          await assertPlaced();
          expect(original.keptCopies.map((row) => row.path)).toEqual(captured ? [] : [path]);
          expect(original.outsideWriteCopies).toEqual([]);
          await there.reopen();
          expect((await pull(there)).fetched).toBe(0);
          await assertPlaced();
          expect((await there.daemon.capture.listKeptCopies()).keptCopies).toEqual(
            original.keptCopies,
          );
          await there.daemon.reconcileCapture();
          await there.daemon.capture.flush();
          await pushUntilDrained(there.daemon.relay);
          await pull(here);
          for (const device of [here, there]) {
            expect(
              (await readdir(device.root)).filter((name) => name.includes("kept copy")),
            ).toEqual([]);
            const { moments } = await device.daemon.capture.listMoments({ limit: 100 });
            expect(moments.some((row) => row.path?.includes("kept copy"))).toBe(false);
          }
          if (captured) {
            expect(await readFile(join(here.root, path))).toEqual(local);
            return;
          }
          readLocalStateFrom(there.daemon.sessions);
          const saved = await there.daemon.capture.saveKeptCopy(original.keptCopies[0]!.id);
          if (saved.status !== "saved") throw new Error(saved.status);
          expect(await readFile(join(there.root, saved.path))).toEqual(local);
          await assertPlaced();
          expect((await there.daemon.capture.listKeptCopies()).keptCopies).toEqual([]);
        },
      });
    },
    60000,
  );
});
