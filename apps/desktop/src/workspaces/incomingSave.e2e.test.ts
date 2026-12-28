import { mkdir, readdir, rmdir, readFile, rename, writeFile, rm, utimes } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import * as outside from "./outsideWriteCopies";
import {
  engine,
  privateOriginals,
  expectPullOriginal,
  testDraftProof,
  pullCaptured,
  pushUntilDrained,
  twoDevices,
  writeAndCapture,
  type Device,
} from "./twoDaemonSync.fixture";
import { waitForCapturedContents } from "./waitForPathMoments";
import { checkDraftOriginals, draftSnapshot } from "./privateDraftReview";
import { createTestScratch } from "./testTemp";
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
  it("keeps a local save under a part-backed binary", async () => {
    const body = Buffer.alloc(11 * 1024 * 1024, 0xff);
    await twoDevices({
      largeFiles: true,
      seed: async (here) => {
        await writeFile(join(here.root, path), body);
        await here.daemon.capture.flush();
        await here.daemon.sessions.run(here.daemon.workspace, (binding) =>
          new VersionedLiveAdapter(binding.client, binding.workspace, {
            workspaceId: here.daemon.workspace.workspaceId,
          }).trackLargeFile({ path, upgrade: true }),
        );
        await waitForCapturedContents(here.daemon.capture, path, body, 1);
      },
      work: async (here, there) => {
        const sent = await here.daemon.relay.sendLargeFiles();
        expect(sent).toMatchObject({ accepted: true, refused: [] });
        await pushUntilDrained(here.daemon.relay);
        const read = VersionedLiveAdapter.prototype.readBinaryFileUpTo;
        let saved = false;
        vi.spyOn(VersionedLiveAdapter.prototype, "readBinaryFileUpTo").mockImplementationOnce(
          async function (this: VersionedLiveAdapter, ...args) {
            const result = await read.apply(this, args);
            await writeFile(join(there.root, path), local);
            saved = true;
            return result;
          },
        );
        await pull(there);
        expect(saved).toBe(true);
        expect((await readFile(join(there.root, path))).equals(body)).toBe(true);
        if (process.platform !== "win32") {
          await expectPullOriginal(there, path, local);
          return;
        }
        expect((await there.daemon.capture.listKeptCopies()).keptCopies).toEqual([]);
        expect(await privateOriginals(there)).toEqual([local]);
        if (process.platform === "win32") {
          await there.reopen();
          await there.daemon.sessions.run(there.daemon.workspace, async (binding) => {
            const adapter = new VersionedLiveAdapter(binding.client, binding.workspace, {
              workspaceId: there.daemon.workspace.workspaceId,
            });
            const proof = testDraftProof;
            const wrong = "b".repeat(64);
            expect(await adapter.privateDraftBinding()).toMatchObject({
              binding: expect.stringMatching(/^[0-9a-f]{64}$/),
            });
            for (const key of [wrong, null])
              expect(await adapter.privateDrafts({ proof: key })).toEqual({
                drafts: [],
                blocked: true,
              });
            const list = await adapter.privateDrafts({ proof });
            expect(list).toEqual({
              drafts: [
                { id: expect.any(String), path, bytes: local.length, keptAtMs: expect.any(Number) },
              ],
              blocked: false,
            });
            const id = list.drafts[0]!.id;
            expect(
              (
                await draftSnapshot(
                  there.root,
                  checkDraftOriginals(engine.require),
                  there.daemon.workspace.workspaceId,
                )
              ).versions,
            ).toEqual([id]);
            const dir = join(there.root, ".dohc", "engine", "private-pull");
            const staged = join(
              dir,
              (await readdir(dir)).find((n) => n.endsWith(".0"))!,
            );
            const parked = join(there.root, ".dohc", "engine", "parked");
            await rename(staged, parked);
            try {
              await writeFile(staged, local);
              await expect(
                draftSnapshot(
                  there.root,
                  checkDraftOriginals(engine.require),
                  there.daemon.workspace.workspaceId,
                ),
              ).rejects.toThrow();
            } finally {
              await rm(staged, { force: true });
              await rename(parked, staged);
            }
            await expect(adapter.discardPrivateDraft({ proof: wrong, id })).rejects.toThrow();
            await expect(
              adapter.preparePrivateDraft({
                proof,
                id,
                destination: join(there.root, "synced.png"),
              }),
            ).rejects.toThrow();
            const destination = join(await createTestScratch("local-export-"), "saved.png");
            const prepare = () => adapter.preparePrivateDraft({ proof, id, destination });
            const cancelled = await prepare();
            await adapter.finishPrivateDraft({ ...cancelled, proof, commit: false });
            await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" });
            const copy = await prepare();
            await expect(
              adapter.finishPrivateDraft({ ...copy, proof: wrong, commit: true }),
            ).rejects.toThrow();
            await adapter.finishPrivateDraft({ ...copy, proof, commit: true });
            await expect(
              adapter.finishPrivateDraft({ ...copy, proof, commit: true }),
            ).rejects.toThrow();
            expect(await readFile(destination)).toEqual(local);
            await expect(prepare()).rejects.toThrow();
            expect(await privateOriginals(there)).toEqual([local]);
            await adapter.discardPrivateDraft({ proof, id });
            await expect(adapter.discardPrivateDraft({ proof, id })).rejects.toThrow();
            expect(await privateOriginals(there)).toEqual([]);
            expect(
              (await draftSnapshot(there.root, checkDraftOriginals(engine.require))).versions,
            ).toEqual([]);
            expect(await adapter.privateDrafts({ proof })).toEqual({ drafts: [], blocked: false });
            expect(await readFile(destination)).toEqual(local);
          });
        }
        expect((await readdir(there.root)).filter((n) => n.includes("kept copy"))).toEqual([]);
      },
    });
  }, 120000);
  it("places a stored binary over an empty directory", async () => {
    await twoDevices({
      seed: (here) => writeAndCapture(here.daemon, here.root, path, remote),
      prepare: (root) => mkdir(join(root, path)),
      work: async (_here, there) => {
        vi.spyOn(VersionedLiveAdapter.prototype, "readBinaryFileUpTo").mockResolvedValue({
          sha256: createHash("sha256").update(remote).digest("hex"),
        });
        await pull(there);
        expect(await readFile(join(there.root, path))).toEqual(remote);
      },
    });
  }, 60000);
  it("places a file over a tree of empty directories", async () => {
    const name = "report.txt";
    await twoDevices({
      seed: (here) => writeAndCapture(here.daemon, here.root, name, "incoming\n"),
      prepare: async (root) => {
        await mkdir(join(root, name, "empty"), { recursive: true });
      },
      work: async (_here, there) => {
        await pull(there);
        expect(await readFile(join(there.root, name), "utf8")).toBe("incoming\n");
        expect((await there.daemon.capture.listKeptCopies()).keptCopies).toEqual([]);
      },
    });
  }, 60000);

  it("protects a save when an empty directory gives way to a file", async () => {
    const name = "report.txt";
    await twoDevices({
      seed: (here) => writeAndCapture(here.daemon, here.root, name, "incoming\n"),
      prepare: async (root) => {
        await mkdir(join(root, name));
      },
      work: async (_here, there) => {
        const file = join(there.root, name);
        const replace = VersionedLiveAdapter.prototype.replaceFile;
        const heads = VersionedLiveAdapter.prototype.materializeHeads;
        let saved = false;
        const save = async () => {
          if (saved) return;
          await rmdir(file).catch((err: NodeJS.ErrnoException) => {
            if (err.code !== "ENOENT") throw err;
          });
          await writeFile(file, "mine\n");
          saved = true;
        };
        vi.spyOn(VersionedLiveAdapter.prototype, "replaceFile").mockImplementation(async function (
          this: VersionedLiveAdapter,
          input,
        ) {
          if (input.path === name) await save();
          return replace.call(this, input);
        });
        vi.spyOn(VersionedLiveAdapter.prototype, "materializeHeads").mockImplementation(
          async function (this: VersionedLiveAdapter, input) {
            if (input.some((item) => item.path === name)) await save();
            return heads.call(this, input);
          },
        );
        await pull(there);
        expect(saved).toBe(true);
        expect(await readFile(file, "utf8")).toBe("incoming\n");
        await expectPullOriginal(there, name, Buffer.from("mine\n"));
      },
    });
  }, 60000);

  it.each(["write", "delete"])(
    "does not keep an untouched file when two changes end in %s",
    async (operation) => {
      await twoDevices({
        seed: (here) => writeAndCapture(here.daemon, here.root, path, base),
        work: async (here, there) => {
          await pull(there);
          await writeAndCapture(here.daemon, here.root, path, picture(4));
          if (operation === "write") await writeAndCapture(here.daemon, here.root, path, remote);
          else {
            await rm(join(here.root, path));
            await here.daemon.reconcileCapture();
            await here.daemon.capture.flush();
          }
          expect((await pushUntilDrained(here.daemon.relay)).pushed).toBeGreaterThanOrEqual(2);
          await pull(there);
          const file = join(there.root, path);
          if (operation === "write") expect(await readFile(file)).toEqual(remote);
          else await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
          expect((await there.daemon.capture.listKeptCopies()).keptCopies).toEqual([]);
        },
      });
    },
    60000,
  );

  it.each(["plain.txt", "page.md"])(
    "does not keep a locally captured %s when deleted by a peer",
    async (name) => {
      await twoDevices({
        seed: (here) => writeAndCapture(here.daemon, here.root, name, "original\n"),
        work: async (here, there) => {
          await pull(there);
          await rm(join(there.root, name));
          await there.daemon.reconcileCapture();
          await there.daemon.capture.flush();
          expect((await pushUntilDrained(there.daemon.relay)).pushed).toBeGreaterThan(0);
          await pull(here);
          await expect(readFile(join(here.root, name))).rejects.toMatchObject({ code: "ENOENT" });
          expect((await here.daemon.capture.listKeptCopies()).keptCopies).toEqual([]);
        },
      });
    },
    60000,
  );

  it("does not keep an untouched locally renamed file during a remote edit", async () => {
    await twoDevices({
      seed: (here) => writeAndCapture(here.daemon, here.root, path, base),
      work: async (here, there) => {
        await pull(there);
        const old = new Date(Date.now() - 60_000);
        await utimes(join(there.root, path), old, old);
        await there.daemon.reconcileCapture();
        await there.daemon.capture.flush();
        const renamed = "moved.png";
        await rename(join(there.root, path), join(there.root, renamed));
        await there.daemon.reconcileCapture();
        await there.daemon.capture.flush();
        expect((await there.daemon.capture.listMoments({ limit: 100 })).moments).toContainEqual(
          expect.objectContaining({ operation: "rename", path: renamed }),
        );
        expect((await pushUntilDrained(there.daemon.relay)).pushed).toBeGreaterThan(0);
        await pull(here);
        await writeAndCapture(here.daemon, here.root, renamed, remote);
        await pushUntilDrained(here.daemon.relay);
        await pull(there);
        expect(await readFile(join(there.root, renamed))).toEqual(remote);
        expect((await there.daemon.capture.listKeptCopies()).keptCopies).toEqual([]);
      },
    });
  }, 60000);

  it("preserves an older revision deliberately saved before disk inspection", async () => {
    const create = outside.outsideWriteCopies;
    let restore: (() => Promise<void>) | undefined;
    vi.spyOn(outside, "outsideWriteCopies").mockImplementation((workspace) => {
      const copies = create(workspace);
      const check = copies.beforeWrite;
      copies.beforeWrite = async (...args) => {
        if (args[0] === path && restore) {
          const run = restore;
          restore = undefined;
          await run();
        }
        return check(...args);
      };
      return copies;
    });
    await twoDevices({
      seed: (here) => writeAndCapture(here.daemon, here.root, path, base),
      work: async (here, there) => {
        await pull(there);
        await writeAndCapture(here.daemon, here.root, path, picture(4));
        await pushUntilDrained(here.daemon.relay);
        await pull(there);
        const file = join(there.root, path);
        expect(await readFile(file)).toEqual(picture(4));
        await writeAndCapture(here.daemon, here.root, path, remote);
        await pushUntilDrained(here.daemon.relay);
        restore = () => writeFile(file, base);
        await pull(there);
        expect(await readFile(file)).toEqual(remote);
        await expectPullOriginal(there, path, base);
      },
    });
  }, 60000);

  it
    .runIf(process.platform === "win32" || process.platform === "darwin")
    .each(["binary", "text", "binary edit", "folder edit"])(
    "applies the incoming spelling for %s",
    async (kind) => {
      const folder = kind === "folder edit";
      const path = kind === "text" ? "note.txt" : folder ? "docs/photo.png" : "photo.png";
      await twoDevices({
        seed: (here) =>
          writeAndCapture(here.daemon, here.root, path, kind === "text" ? "note\n" : base),
        work: async (here, there) => {
          await pull(there);
          const renamed = kind === "text" ? "Note.txt" : folder ? "Docs/photo.png" : "Photo.png";
          await rename(
            join(here.root, folder ? "docs" : path),
            join(here.root, folder ? "Docs" : renamed),
          );
          await here.daemon.reconcileCapture();
          await here.daemon.capture.flush();
          if (kind.endsWith("edit")) await writeAndCapture(here.daemon, here.root, renamed, remote);
          expect((await pushUntilDrained(here.daemon.relay)).pushed).toBeGreaterThan(0);
          await pull(there);
          if (kind.endsWith("edit"))
            expect(await readFile(join(there.root, renamed))).toEqual(remote);
          if (!folder) expect(await readdir(there.root)).toContain(renamed);
          expect((await there.daemon.capture.listKeptCopies()).keptCopies).toEqual([]);
        },
      });
    },
    60000,
  );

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
          const kept = await privateOriginals(there);
          const captured =
            interruption === "before placement" &&
            kept.length === 0 &&
            original.keptCopies.length === 0;
          const assertPlaced = async () => {
            if (captured) {
              expect(await readFile(file)).toEqual(local);
              await waitForCapturedContents(there.daemon.capture, path, local, 3);
            } else if (operation === "write") expect(await readFile(file)).toEqual(remote);
            else await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
          };
          await assertPlaced();
          if (process.platform === "win32") {
            expect(original.keptCopies).toEqual([]);
            expect(kept).toEqual(captured ? [] : [local]);
          } else expect(original.keptCopies.map((row) => row.path)).toEqual(captured ? [] : [path]);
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
          await expectPullOriginal(there, path, local);
          await assertPlaced();
          expect((await there.daemon.capture.listKeptCopies()).keptCopies).toEqual([]);
        },
      });
    },
    60000,
  );
});
