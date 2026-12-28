import * as outside from "./outsideWriteCopies";
import { holdWithoutShareDelete } from "./workspaceEngineCaptureRust.fixture";
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  engine,
  privateOriginals,
  expectPullOriginal,
  pullCaptured,
  pushUntilDrained,
  twoDevices,
  writeAndCapture,
  type Device,
} from "./twoDaemonSync.fixture";
import { readLocalStateFrom } from "./workspaceLocalState";

afterEach(() => readLocalStateFrom(null));
const picture = (n: number) => Buffer.from([0xff, 0, n]);
async function send(a: Device, b: Device, beforePlacement?: () => Promise<void>) {
  await a.daemon.reconcileCapture();
  await a.daemon.capture.flush();
  await pushUntilDrained(a.daemon.relay);
  readLocalStateFrom(b.daemon.sessions);
  if (!beforePlacement) return pullCaptured(b.daemon.relay, b.daemon.capture);
  // Restore after the pull starts. A save before that can enter ordinary
  // History during capture, in which case there is no unrecorded save to keep.
  return b.daemon.relay.pull((apply) =>
    b.daemon.capture.runRelaySync((materialize) =>
      apply(async (changes) => {
        await beforePlacement();
        await materialize(changes);
      }),
    ),
  );
}
describe.skipIf(engine.missing || !["win32", "darwin"].includes(process.platform))(
  "pulling renamed files",
  () => {
    it("preserves a completed save after a Greek folder changes case", async () => {
      const path = "A\u03a3/photo.png";
      const other = "a\u03c3";
      const create = outside.outsideWriteCopies;
      let saved = false;
      vi.spyOn(outside, "outsideWriteCopies").mockImplementation((workspace) => {
        const copies = create(workspace);
        const check = copies.beforeWrite;
        copies.beforeWrite = async (...args) => {
          if (args[0] !== path || args[1] !== null) return check(...args);
          await rename(join(workspace.rootPath, "A\u03a3"), join(workspace.rootPath, other));
          const file = join(workspace.rootPath, path);
          expect(await readFile(file)).toEqual(picture(1));
          const result = await check(...args);
          await writeFile(file, picture(3));
          saved = true;
          return result;
        };
        return copies;
      });
      try {
        await twoDevices({
          seed: (a) => writeAndCapture(a.daemon, a.root, path, picture(1)),
          work: async (a, b) => {
            await send(a, b);
            await rm(join(a.root, path));
            await send(a, b);
            expect(saved).toBe(true);
            await expectPullOriginal(b, path, picture(3));
          },
        });
      } finally {
        vi.restoreAllMocks();
      }
    }, 60000);
    it("does not publish a copy after a peer edits before renaming", async () => {
      await twoDevices({
        seed: (a) => writeAndCapture(a.daemon, a.root, "note.txt", "v1"),
        work: async (a, b) => {
          await send(a, b);
          await writeAndCapture(a.daemon, a.root, "note.txt", "v2");
          await rename(join(a.root, "note.txt"), join(a.root, "Note.txt"));
          await send(a, b);
          expect(await readFile(join(b.root, "Note.txt"), "utf8")).toEqual("v2");
          expect((await readdir(b.root)).filter((name) => name.includes("kept copy"))).toEqual([]);
          const copies = await b.daemon.capture.listKeptCopies();
          expect(copies.keptCopies).toEqual([]);
          expect(copies.outsideWriteCopies).toEqual([]);
        },
      });
    }, 60000);
    it("lets the new spelling keep a grown file once", async () => {
      await twoDevices({
        seed: (a) => writeAndCapture(a.daemon, a.root, "film.bin", picture(1)),
        work: async (a, b) => {
          await send(a, b);
          const grown = Buffer.alloc(11 * 1024 * 1024, 0xfe);
          await writeFile(join(b.root, "film.bin"), grown);
          await rename(join(a.root, "film.bin"), join(a.root, "Film.bin"));
          await send(a, b);
          expect((await readFile(join(b.root, "Film.bin"))).equals(picture(1))).toBe(true);
          const kept = (await readdir(b.root)).filter((name) => name.includes("kept copy"));
          if (process.platform === "win32") {
            expect(kept).toEqual([]);
            expect((await privateOriginals(b))[0]?.equals(grown)).toBe(true);
          } else {
            expect(kept).toHaveLength(1);
            expect((await readFile(join(b.root, kept[0]!))).equals(grown)).toBe(true);
          }
          await b.reopen();
          await send(a, b);
          expect((await b.daemon.capture.listKeptCopies()).outsideWriteCopies).toHaveLength(
            process.platform === "win32" ? 0 : 1,
          );
        },
      });
    }, 120000);
    it("preserves an older revision saved under the previous spelling", async () => {
      await twoDevices({
        seed: (a) => writeAndCapture(a.daemon, a.root, "photo.png", picture(1)),
        work: async (a, b) => {
          await send(a, b);
          await rename(join(a.root, "photo.png"), join(a.root, "Photo.png"));
          await a.daemon.reconcileCapture();
          await a.daemon.capture.flush();
          await writeAndCapture(a.daemon, a.root, "Photo.png", picture(2));
          await send(a, b);
          expect(await readFile(join(b.root, "Photo.png"))).toEqual(picture(2));
          await writeAndCapture(a.daemon, a.root, "Photo.png", picture(3));
          await send(a, b, async () => {
            await rename(join(b.root, "Photo.png"), join(b.root, "photo.png"));
            await writeFile(join(b.root, "photo.png"), picture(1));
          });
          expect(await readFile(join(b.root, "Photo.png"))).toEqual(picture(3));
          await expectPullOriginal(b, "Photo.png", picture(1));
        },
      });
    }, 120000);
    it.each([false, true])(
      "uses the latest placement after a folder is renamed back, restored %s",
      async (restored) => {
        await twoDevices({
          seed: (a) => writeAndCapture(a.daemon, a.root, "docs/photo.png", picture(1)),
          work: async (a, b) => {
            await send(a, b);
            const pin = join(b.root, "docs", "held.tmp");
            await writeFile(pin, "held");
            const release =
              process.platform === "win32" ? await holdWithoutShareDelete(pin) : undefined;
            try {
              for (const [from, to, n] of [
                ["docs", "Docs", 2],
                ["Docs", "docs", 3],
              ] as const) {
                await rename(join(a.root, from), join(a.root, to));
                await a.daemon.reconcileCapture();
                await a.daemon.capture.flush();
                await writeAndCapture(a.daemon, a.root, to + "/photo.png", picture(n));
                await send(
                  a,
                  b,
                  n === 3 && restored
                    ? () => writeFile(join(b.root, "docs/photo.png"), picture(1))
                    : undefined,
                );
                expect(await readFile(join(b.root, "docs/photo.png"))).toEqual(picture(n));
                if (release) expect(await readdir(b.root)).toContain("docs");
                const copies = await b.daemon.capture.listKeptCopies();
                if (process.platform === "win32") {
                  expect(copies.keptCopies).toEqual([]);
                  expect(await privateOriginals(b)).toEqual(
                    n === 3 && restored ? [picture(1)] : [],
                  );
                } else
                  expect(copies.keptCopies.map((row) => row.path)).toEqual(
                    n === 3 && restored ? ["docs/photo.png"] : [],
                  );
              }
            } finally {
              await release?.();
            }
          },
        });
      },
      120000,
    );
  },
);
