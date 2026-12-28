import { mkdir, readFile, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import {
  engine,
  deletedPaths,
  pullCaptured,
  pushUntilDrained,
  twoDevices,
  writeAndCapture,
  type Device,
} from "./twoDaemonSync.fixture";
import { readLocalStateFrom } from "./workspaceLocalState";

function pull({ daemon }: Device) {
  readLocalStateFrom(daemon.sessions);
  return pullCaptured(daemon.relay, daemon.capture);
}
afterEach(() => {
  vi.restoreAllMocks();
  readLocalStateFrom(null);
});

describe.skipIf(engine.missing || process.platform !== "win32")(
  "a save after the desktop checks History",
  () => {
    it("places a protected file over an empty folder tree", async () => {
      await twoDevices({
        passphrase: "disposable fixture only",
        seed: (here) => writeAndCapture(here.daemon, here.root, "config.env", "SAMPLE=first\n"),
        prepare: async (root) => {
          await mkdir(join(root, "config.env", "empty"), { recursive: true });
        },
        work: async (_here, there) => {
          await pull(there);
          expect(
            (await readFile(join(there.root, "config.env"), "utf8")) === "SAMPLE=first\n",
          ).toBe(true);
        },
      });
    }, 60000);

    it("sets aside an independent protected file with a non-ASCII case collision", async () => {
      const path = "\u00e9cole.env";
      const alias = "\u00c9cole.env";
      await twoDevices({
        passphrase: "disposable fixture only",
        seed: (here) => writeAndCapture(here.daemon, here.root, path, "SAMPLE=next\n"),
        work: async (_here, there) => {
          const { daemon, root } = there;
          await writeAndCapture(daemon, root, alias, "SAMPLE=before\n");
          await pull(there);
          expect(await readdir(root)).toContain(alias);
          expect((await readFile(join(root, alias), "utf8")) === "SAMPLE=before\n").toBe(true);
          const status = await daemon.sessions.run(
            daemon.workspace,
            async ({ client, workspace: handle }) =>
              new VersionedLiveAdapter(client, handle, {
                workspaceId: daemon.workspace.workspaceId,
              }).watcherStatus(),
          );
          expect(status.setAsideFiles).toContainEqual({ reason: "name", count: 1, paths: [path] });
        },
      });
    }, 60000);

    it("still sends an intentional deletion after receiving a protected update", async () => {
      await twoDevices({
        passphrase: "disposable fixture only",
        seed: (here) => writeAndCapture(here.daemon, here.root, ".env", "SAMPLE=initial\n"),
        work: async (here, there) => {
          await pull(there);
          await writeAndCapture(here.daemon, here.root, ".env", "SAMPLE=next\n");
          await pushUntilDrained(here.daemon.relay);
          await pull(there);
          const target = join(there.root, ".env");
          expect((await readFile(target, "utf8")) === "SAMPLE=next\n").toBe(true);
          await rm(target);
          await there.daemon.reconcileCapture();
          await there.daemon.capture.flush();
          expect(await deletedPaths(there)).toContain(".env");
          expect((await pushUntilDrained(there.daemon.relay)).pushed).toBeGreaterThan(0);
          await pull(here);
          expect(await deletedPaths(here)).toContain(".env");
          await expect(readFile(join(here.root, ".env"))).rejects.toMatchObject({ code: "ENOENT" });
        },
      });
    }, 60000);

    it("leaves the original alone if its recovery copy disappears before replacement", async () => {
      await twoDevices({
        passphrase: "disposable fixture only",
        seed: (here) => writeAndCapture(here.daemon, here.root, ".env", "SAMPLE=initial\n"),
        work: async (here, there) => {
          await pull(there);
          const file = join(there.root, ".env");
          await writeAndCapture(here.daemon, here.root, ".env", "SAMPLE=next\n");
          await pushUntilDrained(here.daemon.relay);
          const original = VersionedLiveAdapter.prototype.placeProtectedPull;
          let attempted = false;
          vi.spyOn(VersionedLiveAdapter.prototype, "placeProtectedPull").mockImplementation(
            async function (this: VersionedLiveAdapter, input) {
              if (!input.copyId) return original.call(this, input);
              const folder = join(there.root, ".dohc/local/protected-copies");
              const names = await readdir(folder);
              expect(names).toHaveLength(1);
              await rm(join(folder, names[0]!));
              attempted = true;
              return original.call(this, input);
            },
          );
          const local = "SAMPLE=mine\n";
          await writeFile(file, local);
          await expect(pull(there)).rejects.toThrow();
          expect(attempted).toBe(true);
          expect((await readFile(file, "utf8")) === local).toBe(true);
        },
      });
    }, 60000);

    it.each([
      { from: ".env", to: ".ENV", edited: false },
      { from: ".env", to: ".ENV", edited: true },
      { from: "\u00c9cole.env", to: "\u00e9cole.env", edited: false },
      { from: "\u00c9cole.env", to: "\u00e9cole.env", edited: true },
    ])(
      "keeps a changed protected alias once, $from, local edit $edited",
      async ({ from, to, edited }) => {
        await twoDevices({
          passphrase: "disposable fixture only",
          seed: (here) => writeAndCapture(here.daemon, here.root, from, "SAMPLE=initial\n"),
          work: async (here, there) => {
            await pull(there);
            await rm(join(here.root, from));
            await here.daemon.reconcileCapture();
            await here.daemon.capture.flush();
            await writeAndCapture(here.daemon, here.root, to, "SAMPLE=next\n");
            await pushUntilDrained(here.daemon.relay);
            if (edited) {
              const original = VersionedLiveAdapter.prototype.placeProtectedPull;
              vi.spyOn(VersionedLiveAdapter.prototype, "placeProtectedPull").mockImplementationOnce(
                async function (this: VersionedLiveAdapter, input) {
                  await writeFile(join(there.root, from), "SAMPLE=mine\n");
                  return original.call(this, input);
                },
              );
            }
            await pull(there);
            expect(await readdir(there.root)).toContain(to);
            expect((await readFile(join(there.root, to), "utf8")) === "SAMPLE=next\n").toBe(true);
            const copies = await there.daemon.capture.listKeptCopies();
            expect(copies.protectedCopies?.map(([path]) => path)).toEqual(edited ? [to] : []);
            if (edited) {
              await there.daemon.capture.restoreProtectedCopy(copies.protectedCopies![0]![1]);
              expect((await readFile(join(there.root, to), "utf8")) === "SAMPLE=mine\n").toBe(true);
            }
          },
        });
      },
      60000,
    );

    it.each(["restored", "new", "reopened", "folder"])(
      "leaves later saves alone when a finished deletion arrives again (%s)",
      async (phase) => {
        await twoDevices({
          passphrase: "disposable fixture only",
          seed: (here) => writeAndCapture(here.daemon, here.root, ".env", "SAMPLE=initial\n"),
          work: async (here, there) => {
            await pull(there);
            await rm(join(here.root, ".env"));
            await here.daemon.reconcileCapture();
            await here.daemon.capture.flush();
            await pushUntilDrained(here.daemon.relay);
            const file = join(there.root, ".env");
            await expect(
              there.daemon.relay.pull((apply) =>
                there.daemon.capture.runRelaySync((materialize) =>
                  apply(async (paths) => {
                    if (phase === "folder") {
                      await rm(file);
                      await mkdir(file);
                    }
                    await materialize(paths);
                    if (phase === "folder") await rmdir(file);
                    else await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
                    throw new Error("stopped before cursor commit");
                  }),
                ),
              ),
            ).rejects.toThrow("stopped before cursor commit");
            const local =
              phase === "restored" || phase === "folder" ? "SAMPLE=initial\n" : "SAMPLE=new\n";
            await writeFile(file, local);
            if (phase === "reopened") await there.reopen();
            await pull(there);
            expect((await readFile(file, "utf8")) === local).toBe(true);
            expect((await there.daemon.capture.listKeptCopies()).protectedCopies).toEqual([]);
          },
        });
      },
      60000,
    );

    it.each(["vacant", "occupied", "placed"])(
      "resumes a protected update after stopping with the name %s",
      async (phase) => {
        await twoDevices({
          passphrase: "disposable fixture only",
          seed: (here) => writeAndCapture(here.daemon, here.root, ".env", "SAMPLE=initial\n"),
          work: async (here, there) => {
            await pull(there);
            const path = join(there.root, ".env");
            const tmp = join(there.root, ".dohc/local/.protected-pull.tmp");
            const incoming = "SAMPLE=next\n";
            const mine = "SAMPLE=local\n";
            await writeAndCapture(here.daemon, here.root, ".env", incoming);
            await pushUntilDrained(here.daemon.relay);
            const original = VersionedLiveAdapter.prototype.placeProtectedPull;
            vi.spyOn(VersionedLiveAdapter.prototype, "placeProtectedPull").mockImplementationOnce(
              async function (this: VersionedLiveAdapter, input) {
                if (phase === "placed") {
                  expect(await original.call(this, input)).toBe("done");
                } else {
                  // Reproduce the disk boundary after removing a recorded
                  // original and before placing the flushed private temp.
                  await writeFile(tmp, incoming);
                  await rm(path);
                  if (phase === "occupied") await writeFile(path, mine);
                }
                throw new Error("interrupted placement");
              },
            );
            await expect(pull(there)).rejects.toThrow("interrupted placement");
            await there.reopen();
            // Restarting creates a daemon. The workspace itself opens lazily.
            await there.daemon.sessions.run(there.daemon.workspace, async () => {});
            await expect(readFile(tmp)).rejects.toMatchObject({ code: "ENOENT" });
            await there.daemon.reconcileCapture();
            await there.daemon.capture.flush();
            expect(await deletedPaths(there)).not.toContain(".env");
            await pushUntilDrained(there.daemon.relay);
            await pull(there);
            await expect(readFile(tmp)).rejects.toMatchObject({ code: "ENOENT" });
            expect((await readFile(path, "utf8")) === incoming).toBe(true);
            const copies = await there.daemon.capture.listKeptCopies();
            expect(copies.protectedCopies?.length ?? 0).toBe(phase === "occupied" ? 1 : 0);
            if (phase === "occupied") {
              await there.daemon.capture.restoreProtectedCopy(copies.protectedCopies![0]![1]);
              expect((await readFile(path, "utf8")) === mine).toBe(true);
            }
          },
        });
      },
      60000,
    );

    it.each(["write", "delete"])(
      "keeps a protected change private during a peer %s",
      async (operation) => {
        const path = ".env";
        const first = "SAMPLE=first\n";
        const next = "SAMPLE=next\n";
        const local = "SAMPLE=local\n";
        await twoDevices({
          passphrase: "disposable fixture only",
          seed: (here) => writeAndCapture(here.daemon, here.root, path, first),
          work: async (here, there) => {
            await pull(there);
            const file = join(there.root, path);
            expect((await readFile(file, "utf8")) === first).toBe(true);
            if (operation === "write") await writeAndCapture(here.daemon, here.root, path, next);
            else {
              await rm(join(here.root, path));
              await here.daemon.reconcileCapture();
              await here.daemon.capture.flush();
            }
            expect((await pushUntilDrained(here.daemon.relay)).pushed).toBeGreaterThan(0);
            const original = VersionedLiveAdapter.prototype.placeProtectedPull;
            let saved = false;
            vi.spyOn(VersionedLiveAdapter.prototype, "placeProtectedPull").mockImplementation(
              async function (this: VersionedLiveAdapter, input) {
                if (!saved && input.path === path && input.observed === first) {
                  await writeFile(file, local);
                  saved = true;
                }
                return original.call(this, input);
              },
            );
            await pull(there);
            expect(saved).toBe(true);
            await expect(
              readFile(join(there.root, ".dohc/local/.protected-pull.tmp")),
            ).rejects.toMatchObject({ code: "ENOENT" });
            await there.reopen();
            await pull(there);
            const copies = await there.daemon.capture.listKeptCopies();
            expect(copies.outsideWriteCopies).toEqual([]);
            expect(copies.keptCopies).toEqual([]);
            expect(copies.protectedCopies?.map(([name]) => name)).toEqual([path]);
            if (operation === "write") expect((await readFile(file, "utf8")) === next).toBe(true);
            else await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
            await there.daemon.capture.restoreProtectedCopy(copies.protectedCopies![0]![1]);
            expect((await readFile(file, "utf8")) === local).toBe(true);
          },
        });
      },
      60000,
    );
  },
);
