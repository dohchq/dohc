import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { protectedWriteCopies } from "./protectedWriteCopies";
import { createTestScratch } from "./testTemp";
import {
  deletedPaths,
  engine,
  expectPullOriginal,
  openEditor,
  pullCaptured,
  pushUntilDrained,
  testDraftProof,
  twoDevices,
  typeAtEnd,
  writeAndCapture,
  type Device,
} from "./twoDaemonSync.fixture";
import { readLocalStateFrom } from "./workspaceLocalState";

const has = (device: Device, path: string) => existsSync(join(device.root, path));
const text = (device: Device, path: string) => readFile(join(device.root, path), "utf8");
const write = (device: Device, path: string, contents: string | Buffer) =>
  writeAndCapture(device.daemon, device.root, path, contents);
const push = ({ daemon }: Device) => pushUntilDrained(daemon.relay);
const pull = ({ daemon }: Device) => {
  // Both computers run in this process. A kept copy arriving on the
  // return trip must check the receiving computer's own notices.
  readLocalStateFrom(daemon.sessions);
  return pullCaptured(daemon.relay, daemon.capture);
};

/** Sends all that a restart and a look at the whole folder find on `from`. */
async function restartLookAndSend(from: Device, to: Device) {
  await from.reopen();
  await from.daemon.reconcileCapture();
  await from.daemon.capture.flush();
  await push(from);
  await pull(to);
}

const leaveOutRenders = async (root: string) => {
  await mkdir(join(root, ".dohc"), { recursive: true });
  await writeFile(
    join(root, ".dohc/files.toml"),
    '[[rule]]\npath = "renders/**"\ntracked = false\n',
  );
};
const person = { kind: "human", humanId: "local-person" } as const;
const picture = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);

afterEach(() => readLocalStateFrom(null));

describe.skipIf(engine.missing)("a file from another computer that this one can't hold", () => {
  it("keeps files on the other computer when a rule starts leaving them out", async () => {
    const note = "renders/note.md";
    const photo = "renders/picture.png";
    const missing = "renders/missing.md";
    await twoDevices({
      seed: async (here) => {
        await write(here, note, "shared\n");
        await write(here, photo, picture);
        await write(here, missing, "also shared\n");
      },
      work: async (here, there) => {
        await pull(there);
        expect(await text(there, note)).toBe("shared\n");
        expect(await readFile(join(there.root, photo))).toEqual(picture);
        await there.reopen(async (root) => {
          await leaveOutRenders(root);
          await rm(join(root, missing));
        });
        await writeFile(join(there.root, note), "private\n");
        await restartLookAndSend(there, here);
        expect([note, photo, missing].filter((path) => !has(here, path))).toEqual([]);
        expect(await deletedPaths(there)).toEqual([]);
        expect(await text(here, note)).toBe("shared\n");
        expect(await readFile(join(here.root, photo))).toEqual(picture);
        const { sessions, workspace } = there.daemon;
        await sessions.run(workspace, async (binding) => {
          const { workspaceId } = workspace;
          const adapter = new VersionedLiveAdapter(binding.client, binding.workspace, {
            workspaceId,
          });
          const version = { workspaceId, versionId: "main" };
          expect(await adapter.readTextFile({ ...version, path: note })).toBeNull();
          expect(await adapter.readBinaryFile({ ...version, path: photo })).toBeNull();
          expect(await adapter.listTextFileMetadata({ ...version, under: "renders" })).toEqual([]);
          expect(
            (await adapter.resolveFiles({ ...version, targets: [{ path: note }] })).results,
          ).toEqual([{ status: "absent" }]);
        });
        for (const path of [note, missing]) {
          await expect(openEditor(there.daemon, path)).rejects.toThrow("ydoc-file-excluded");
        }

        await write(here, note, "new shared text\n");
        await push(here);
        await pull(there);
        expect(await text(there, note)).toBe("private\n");
        await rm(join(there.root, ".dohc/files.toml"));
        await there.daemon.reconcileCapture();
        await pull(there);
        expect(await text(there, note)).toBe("new shared text\n");
        expect(await text(there, missing)).toBe("also shared\n");
        await expectPullOriginal(there, note, Buffer.from("private\n"));

        // Change the rules again while running. A real deletion on the other
        // computer must leave this computer's own file alone.
        const refusals: string[] = [];
        const editor = await openEditor(there.daemon, note, (_, message) => refusals.push(message));
        await leaveOutRenders(there.root);
        await there.daemon.reconcileCapture();
        await typeAtEnd(editor, "private typing");
        expect(refusals).toEqual([expect.stringContaining("file rules exclude this file")]);
        await editor.session.close();
        const own = Buffer.from([0, 3, 2, 1]);
        await writeFile(join(there.root, photo), own);
        await there.daemon.reconcileCapture();
        await push(there);
        await pull(here);
        expect(await text(here, note)).toBe("new shared text\n");
        expect(await readFile(join(here.root, photo))).toEqual(picture);
        await rm(join(here.root, photo));
        await here.daemon.reconcileCapture();
        await push(here);
        await pull(there);
        expect(await readFile(join(there.root, photo))).toEqual(own);
        expect(await deletedPaths(there)).toEqual([photo]);
      },
    });
  }, 120_000);

  it("keeps the shared Collection across a version switch under a local rule", async () => {
    const path = "renders/record.md";
    const id = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const original = `---\nid: ${id}\n---\nRecord\n`;
    const records = ({ daemon: { workspace, sessions } }: Device) =>
      sessions.run(workspace, async (binding) => {
        const adapter = new VersionedLiveAdapter(binding.client, binding.workspace, {
          workspaceId: workspace.workspaceId,
        });
        if (!(await adapter.listCollections()).collections.length) return [];
        return (await adapter.queryCollectionRecords({ collectionPath: "renders" })).records.map(
          (record) => record.id,
        );
      });
    await twoDevices({
      seed: async (here) => {
        await write(here, "renders/collection.yaml", "fields: {}\n");
        await write(here, path, original);
      },
      work: async (here, there) => {
        await pull(there);
        await expect.poll(() => records(there)).toEqual([id]);
        await here.daemon.capture.createVersion("Draft");
        await leaveOutRenders(here.root);
        await here.daemon.reconcileCapture();
        await here.daemon.capture.switchVersion("main");
        await here.daemon.reconcileCapture();
        await expect.poll(() => records(here)).toEqual([]);
        await push(here);
        await pull(there);
        expect(await records(there)).toEqual([id]);
        await rm(join(here.root, ".dohc/files.toml"));
        await here.daemon.reconcileCapture();
        await pull(here);
        await expect.poll(() => records(here)).toEqual([id]);
        await rm(join(here.root, path));
        await here.daemon.reconcileCapture();
        await push(here);
        await pull(there);
        expect(has(there, path)).toBe(false);
        expect(await deletedPaths(there)).toContain(path);
      },
    });
  }, 120_000);

  for (const { why, folder, prepare, skip } of [
    {
      why: "this computer's rules leave out",
      folder: "renders/",
      prepare: leaveOutRenders,
      skip: false,
    },
    {
      why: "Windows can't name",
      folder: "names~1/",
      prepare: undefined,
      skip: process.platform !== "win32",
    },
  ]) {
    const files = ["note.md", "live.md", "picture.png"].map((name) => `${folder}${name}`);
    it.skipIf(skip)(
      `one ${why} lets the rest arrive, and is never sent back as deleted`,
      async () => {
        await twoDevices({
          seed: async (here) => {
            await write(here, `${folder}note.md`, "first\n");
            await write(here, `${folder}live.md`, "typed\n");
            await write(here, `${folder}picture.png`, picture);
            const editor = await openEditor(here.daemon, `${folder}live.md`);
            await typeAtEnd(editor, "more\n");
            await editor.session.settleNow();
            await editor.session.close();
            await write(here, "plan.md", "plan\n");
          },
          prepare,
          work: async (here, there) => {
            await pull(there);
            expect(await text(there, "plan.md")).toBe("plan\n");
            expect(files.filter((path) => has(there, path))).toEqual([]);

            await restartLookAndSend(there, here);
            expect(files.filter((path) => !has(here, path))).toEqual([]);
            expect(files.filter((path) => has(there, path))).toEqual([]);
            expect(await deletedPaths(there)).toEqual([]);
            expect(await deletedPaths(here)).toEqual([]);

            // One changes and one is deleted on the computer that has them.
            await write(here, `${folder}note.md`, "second\n");
            await rm(join(here.root, `${folder}picture.png`));
            await here.daemon.reconcileCapture();
            await write(here, "after.md", "after\n");
            await push(here);
            await pull(there);
            expect(await text(there, "after.md")).toBe("after\n");
            await restartLookAndSend(there, here);
            expect(await text(here, `${folder}note.md`)).toBe("second\n");
            expect(await deletedPaths(here)).toEqual([`${folder}picture.png`]);
          },
        });
      },
      120_000,
    );
  }

  // Windows also finds "n ames" under the short name it makes for it, "NAMES~1".
  for (const own of ["n ames/.env", "names~1/.env"]) {
    it.skipIf(process.platform !== "win32")(
      `restores a protected one in History, away from this computer's own ${own}`,
      async () => {
        await twoDevices({
          passphrase: "set aside passphrase",
          seed: async (here) => {
            await write(here, "names~1/.env", "KEY=one\n");
            await write(here, "names~1/.env", "KEY=two\n");
            await write(here, "plan.md", "plan\n");
          },
          work: async (here, there) => {
            await pull(there);
            expect(await text(there, "plan.md")).toBe("plan\n");
            await mkdir(dirname(join(there.root, own)));
            await writeFile(join(there.root, own), "KEY=mine\n");

            const { capture } = there.daemon;
            const { moments } = await capture.listMoments({ limit: 100 });
            const latest = moments.find((moment) => moment.path === "names~1/.env");
            await capture.restoreFileToBeforeMoment(latest!.id, person);
            expect(await text(there, own)).toBe("KEY=mine\n");
            await push(there);
            await pull(here);
            expect(await text(here, "names~1/.env")).toBe("KEY=one\n");

            // The same for a change that a sync kept.
            readLocalStateFrom(there.daemon.sessions);
            const copies = protectedWriteCopies(there.daemon.workspace);
            await copies.keep("names~1/.env", "KEY=kept\n", "main");
            const [copy] = await copies.list();
            await capture.restoreProtectedCopy(copy![1]);
            expect(await text(there, own)).toBe("KEY=mine\n");
            await push(there);
            await pull(here);
            expect(await text(here, "names~1/.env")).toBe("KEY=kept\n");
            expect(await deletedPaths(here)).toEqual([]);
          },
        });
      },
      120_000,
    );
  }

  it.skipIf(process.platform !== "win32")(
    "merges the deletion of a protected one past this computer's own file",
    async () => {
      await twoDevices({
        passphrase: "set aside passphrase",
        seed: (here) => write(here, "names~1/.env", "KEY=one\n"),
        work: async (here) => {
          readLocalStateFrom(here.daemon.sessions);
          const { capture } = here.daemon;
          const draft = (await capture.createVersion("Draft")).activeVersionId;
          await rm(join(here.root, "names~1/.env"));
          await here.daemon.reconcileCapture();
          await capture.flush();
          // Without a file there, Windows can't hold the name again.
          await capture.switchVersion("main");
          expect(has(here, "names~1/.env")).toBe(false);
          await mkdir(join(here.root, "names~1"), { recursive: true });
          await writeFile(join(here.root, "names~1/.env"), "KEY=mine\n");

          const merged = await capture.mergeVersionIntoMain(draft);
          expect(merged.replacedProtectedPaths).toEqual(["names~1/.env"]);
          expect(await text(here, "names~1/.env")).toBe("KEY=mine\n");
        },
      });
    },
    120_000,
  );

  it.skipIf(process.platform !== "win32")(
    "restores a change a sync kept to a file whose own name looks like a short one",
    async () => {
      await twoDevices({
        passphrase: "set aside passphrase",
        seed: (here) => write(here, "names~1/.env", "KEY=two\n"),
        work: async (here) => {
          readLocalStateFrom(here.daemon.sessions);
          const copies = protectedWriteCopies(here.daemon.workspace);
          await copies.keep("names~1/.env", "KEY=mine\n", "main");
          const [copy] = await copies.list();
          await here.daemon.capture.restoreProtectedCopy(copy![1]);
          expect(await text(here, "names~1/.env")).toBe("KEY=mine\n");
        },
      });
    },
    120_000,
  );

  it("arrives by itself once this computer's rules allow it", async () => {
    await twoDevices({
      seed: async (here) => {
        await write(here, "renders/note.md", "note\n");
        await write(here, "renders/picture.png", picture);
        await write(here, "plan.md", "plan\n");
      },
      prepare: async (root) => {
        await leaveOutRenders(root);
        // This computer's own file, which its rules keep out of the workspace.
        await mkdir(join(root, "renders"), { recursive: true });
        await writeFile(join(root, "renders/note.md"), "mine\n");
      },
      work: async (here, there) => {
        await pull(there);
        expect(await text(there, "plan.md")).toBe("plan\n");
        expect(await text(there, "renders/note.md")).toBe("mine\n");

        await rm(join(there.root, ".dohc/files.toml"));
        await there.daemon.reconcileCapture();
        await pull(there);
        expect(await readFile(join(there.root, "renders/picture.png"))).toEqual(picture);
        expect(await text(there, "renders/note.md")).toBe("note\n");
        expect(has(there, "renders/note (kept copy).md")).toBe(false);

        await restartLookAndSend(there, here);
        expect(await deletedPaths(here)).toEqual([]);
        expect(await text(here, "renders/note.md")).toBe("note\n");
        expect(has(here, "renders/note (kept copy).md")).toBe(false);
        readLocalStateFrom(there.daemon.sessions);
        await expectPullOriginal(there, "renders/note.md", Buffer.from("mine\n"));
        if (process.platform === "win32") {
          const { sessions, workspace } = there.daemon;
          const destination = join(await createTestScratch("recovered-note-"), "note.md");
          await sessions.run(workspace, async (binding) => {
            const adapter = new VersionedLiveAdapter(binding.client, binding.workspace, {
              workspaceId: workspace.workspaceId,
            });
            const proof = testDraftProof;
            const { drafts, blocked } = await adapter.privateDrafts({ proof });
            expect(blocked).toBe(false);
            expect(drafts.map((draft) => draft.path)).toEqual(["renders/note.md"]);
            const copy = await adapter.preparePrivateDraft({
              proof,
              id: drafts[0]!.id,
              destination,
            });
            await adapter.finishPrivateDraft({ ...copy, proof, commit: true });
          });
          expect(await readFile(destination, "utf8")).toBe("mine\n");
          expect(await text(there, "renders/note.md")).toBe("note\n");
          expect(has(there, "renders/note (kept copy).md")).toBe(false);
        }
      },
    });
  }, 120_000);
});
