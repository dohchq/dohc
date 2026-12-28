import { holdWithoutShareDelete } from "./workspaceEngineCaptureRust.fixture";
import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  engine,
  pullCaptured,
  pushUntilDrained,
  twoDevices,
  writeAndCapture,
  type Device,
} from "./twoDaemonSync.fixture";
import { readLocalStateFrom } from "./workspaceLocalState";

afterEach(() => readLocalStateFrom(null));
const picture = (n: number) => Buffer.from([0xff, 0, n]);
async function send(a: Device, b: Device) {
  await a.daemon.reconcileCapture();
  await a.daemon.capture.flush();
  await pushUntilDrained(a.daemon.relay);
  readLocalStateFrom(b.daemon.sessions);
  await pullCaptured(b.daemon.relay, b.daemon.capture);
}
describe.skipIf(engine.missing || !["win32", "darwin"].includes(process.platform))(
  "pulling renamed files",
  () => {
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
          expect(kept).toHaveLength(1);
          expect((await readFile(join(b.root, kept[0]!))).equals(grown)).toBe(true);
          await b.reopen();
          await send(a, b);
          expect((await b.daemon.capture.listKeptCopies()).outsideWriteCopies).toHaveLength(1);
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
          await rename(join(b.root, "Photo.png"), join(b.root, "photo.png"));
          await writeFile(join(b.root, "photo.png"), picture(1));
          await send(a, b);
          expect(await readFile(join(b.root, "Photo.png"))).toEqual(picture(3));
          expect(
            (await b.daemon.capture.listKeptCopies()).keptCopies.map((row) => row.path),
          ).toEqual(["Photo.png"]);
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
                if (n === 3 && restored)
                  await writeFile(join(b.root, "docs/photo.png"), picture(1));
                await send(a, b);
                expect(await readFile(join(b.root, "docs/photo.png"))).toEqual(picture(n));
                if (release) expect(await readdir(b.root)).toContain("docs");
                const copies = await b.daemon.capture.listKeptCopies();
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
