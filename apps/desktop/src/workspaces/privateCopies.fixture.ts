import { mkdir, readFile, readdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import type { ReadPrivateCopyReviewResult } from "../ipc/privateCopyReviewOperations";
import { createWorkspaceFolder, movableWorkspaceFolder } from "./createWorkspaceFolder";
import { createPrivateCopies } from "./privateCopies";
import type { ApprovedFiles } from "./privateCopyFiles";
import type { WorkspaceCollections } from "./privateCopyRecords";
import { createPrivateCopyReviews } from "./privateCopyReviews";
import { createTestScratch } from "./testTemp";
import { openRealCapture, RESTORER } from "./workspaceEngineCaptureRust.fixture";
import { readLocalStateFrom } from "./workspaceLocalState";

export const lines = (edits: Record<number, string> = {}) =>
  Array.from({ length: 30 }, (_, i) => edits[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";

export const LAYOUT = "canvas-0b8f6c1e-3d5a-4b7c-9e21-6a4f0d2c8b13/canvas.dohc.json";

type Files = Record<string, string | Buffer | null>;
export async function put(root: string, files: Files): Promise<void> {
  for (const [path, value] of Object.entries(files)) {
    const at = join(root, path);
    if (value === null) await rm(at);
    else {
      await mkdir(dirname(at), { recursive: true });
      await writeFile(at, value);
    }
  }
}
export async function onDisk(root: string, at = ""): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(join(root, at), { withFileTypes: true })) {
    if (entry.name === ".dohc") continue;
    const path = at ? `${at}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(found, await onDisk(root, path));
    else found[path] = (await readFile(join(root, path))).toString("latin1");
  }
  return found;
}

// A workspace on its real engine, and dohc's private copies of it.
// A person's answer to a review: whether to merge, or the files to leave out.
type Answer = (review: ReadPrivateCopyReviewResult) => Promise<boolean | number[]>;
export async function open(files: Files, answer: Answer) {
  const home = await createTestScratch("dohc-copies-home-");
  const stateDir = join(home, "state");
  await mkdir(stateDir);
  const real = await openRealCapture("real");
  const trash: string[] = [];
  const questions: ReadPrivateCopyReviewResult[] = [];
  const world = {
    answer,
    write: (approved: ApprovedFiles): Promise<unknown> => real.capture.writeApprovedFiles(approved),
    closed: async (): Promise<void> => {},
    made: async (): Promise<void> => {},
    show: async (): Promise<void> => {},
    name: "Shop" as string | null,
    rootPath: real.root,
    roots: [real.root],
    records: null as WorkspaceCollections["local"],
  };
  readLocalStateFrom(real.sessions);
  const seen = new Set<string>();
  const reviews = createPrivateCopyReviews({
    changed: (workspaceId) => {
      for (const { reviewId } of reviews.list(workspaceId).reviews) {
        if (seen.has(reviewId)) continue;
        seen.add(reviewId);
        void (async () => {
          const review = await reviews.read(workspaceId, reviewId);
          questions.push(review);
          const said = await world.answer(review);
          const decision = said === false ? "decline" : "merge";
          const leaveOut = Array.isArray(said) ? said : undefined;
          await reviews.settle({ workspaceId, reviewId, decision, leaveOut });
        })();
      }
    },
    show: () => world.show(),
    report: (error) => {
      throw error;
    },
  });
  const make = () =>
    createPrivateCopies({
      file: () => join(stateDir, "private-copies.json"),
      workspaceName: () => world.name,
      workspaceRoots: () => world.roots,
      workspace: async (workspaceId) => ({
        workspaceId,
        name: "Shop",
        rootPath: world.rootPath,
        read: (work) => real.withEngine(work),
        collections: async () => ({
          local: world.records,
          synced: false,
          server: async () => null,
        }),
        write: async (approved) => void (await world.write(approved)),
      }),
      copiesHome: () => join(home, "copies"),
      stateDir: () => stateDir,
      createFolder: async (rootPath) => {
        const created = await createWorkspaceFolder({
          rootPath,
          homeDir: home,
          stateDir,
          computer: { id: "this-computer", name: "This computer" } as never,
          kind: "personal",
          newFolderOnly: true,
        });
        await world.made();
        return created;
      },
      copyFolder: (copy) => movableWorkspaceFolder({ ...copy, homeDir: home, stateDir }),
      openFolder: async ({ workspaceId, rootPath }, work) => {
        const folder = { workspaceId, rootPath, attachmentId: Symbol(workspaceId) };
        try {
          return await real.sessions.run(folder, ({ client, workspace }) =>
            work(new VersionedLiveAdapter(client, workspace, { workspaceId }), folder),
          );
        } finally {
          await real.sessions.closeWorkspace(folder);
          await world.closed();
        }
      },
      reviews,
      person: async () => RESTORER,
      trashItem: async (path) => {
        await rename(path, join(home, `trashed-${trash.length}`));
        trash.push(path);
      },
      now: () => 1,
    });
  let copies = make();
  const inWorkspace = { cwd: real.root, workspaceId: "real" };
  try {
    await put(real.root, files);
    // Older than a moment, like most files. The engine rereads one that isn't.
    const before = new Date(Date.now() - 3_600_000);
    for (const path of Object.keys(files)) await utimes(join(real.root, path), before, before);
  } catch (error) {
    await real.stop();
    throw error;
  }
  return {
    real,
    trash,
    questions,
    world,
    home,
    stateDir,
    inWorkspace,
    get copies() {
      return copies;
    },
    // dohc quits and opens again: only the saved list is left.
    restart: () => void (copies = make()),
    async create(name: string, options: { empty?: boolean } = {}) {
      const made = await copies.create({ name, ...options }, inWorkspace);
      if (!made.ok) throw new Error(made.reason);
      const here = { cwd: made.folder, workspaceId: null };
      return {
        made,
        root: made.folder,
        here,
        put: (changed: Files) => put(made.folder, changed),
        update: () => copies.update({}, here),
        review: () => copies.review({}, here),
        merge: () => copies.merge({}, here),
        finish: (discard?: boolean) => copies.finish({ name, discard }, inWorkspace),
        changes: async () => {
          const review = await copies.review({}, here);
          if (!review.ok) throw new Error(review.reason);
          return review.changes.map(({ change, path, from }) =>
            [change, from, path].filter(Boolean).join(" "),
          );
        },
      };
    },
  };
}
export const approve = async () => true;
export const UNTRACKED_DIST = '[[rule]]\npath = "dist/**"\ntracked = false\n';
