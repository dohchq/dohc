import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { sharingWords } from "@dohc/interface-words/sharing";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { atomicWriteFile } from "../atomicReplaceFile";
import { absentAsNull, diskSpelling } from "./diskSpelling";
import { withExclusiveWorkspaceOperation } from "./workspaceAssets";
import { historyPathAdmission, readWorkspaceEnginePolicy } from "./workspaceEnginePolicyFile";
import {
  currentLocalStateOpen,
  localStateDir,
  readOwnedLocalState,
  type LocalStateWorkspace,
} from "./workspaceLocalState";
import { MAX_ENGINE_CAPTURE_BINARY_BYTES } from "./workspaceEngineCaptureLimits";

const Path = z.string().refine(isShareablePath);
const MAX_MOVED_FILES = 1000;
const Files = z.array(z.object({ path: Path, sha256: z.string().regex(/^[0-9a-f]{64}$/u) }));
const Queue = z.array(
  z.object({
    sequence: z.number().int().positive(),
    from: Path,
    to: Path,
    files: Files.min(1).max(MAX_MOVED_FILES),
  }),
);
export type ShareMove = z.infer<typeof Queue>[number] & { via?: string[] };
export type RecordShareMove = (
  workspace: LocalStateWorkspace,
  from: string,
  to: string,
) => Promise<(() => Promise<void>) | undefined>;
export const withinShareMove = (path: string, root: string) =>
  path === root || path.startsWith(root + "/");

async function hasStoredPath(root: string, path: string) {
  const stored = await diskSpelling(root, join(root, path));
  return stored !== null && stored === join(await realpath(root), path);
}

async function movedFiles(root: string, path: string, to = path) {
  if (!(await hasStoredPath(root, path))) return [];
  const admitted = historyPathAdmission(await readWorkspaceEnginePolicy(root));
  const paths: string[] = [];
  const walk = async (entry: string): Promise<void> => {
    if (
      !isShareablePath(entry) ||
      !isShareablePath(to + entry.slice(path.length)) ||
      paths.length > MAX_MOVED_FILES
    )
      return;
    const stat = await lstat(join(root, entry));
    if (stat.isDirectory()) {
      for (const name of (await readdir(join(root, entry))).sort()) await walk(entry + "/" + name);
    } else if (
      stat.isFile() &&
      stat.size <= MAX_ENGINE_CAPTURE_BINARY_BYTES &&
      admitted(to + entry.slice(path.length))
    )
      paths.push(entry);
  };
  await walk(path);
  if (paths.length > MAX_MOVED_FILES) return null;
  const files = [];
  for (const entry of paths) {
    const hash = createHash("sha256");
    const file = await open(join(root, entry), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    } finally {
      await file.close();
    }
    files.push({ path: to + entry.slice(path.length), sha256: hash.digest("hex") });
  }
  return files;
}

const QUEUE = "share-moves.json";
/** Reading doesn't wait for the engine to open the home. Only writing needs that. */
const readQueue = (workspace: LocalStateWorkspace): Promise<ShareMove[]> =>
  readOwnedLocalState(workspace.rootPath, async (dir) => {
    const path = dir && join(dir, QUEUE);
    const entry = path && (await lstat(path).catch(absentAsNull));
    if (!entry) return [];
    if (!entry.isFile()) throw new Error(sharingWords.appLinkMoveRecordError);
    return Queue.parse(JSON.parse(await readFile(path, "utf8")));
  });
const writeQueue = async (workspace: LocalStateWorkspace, queue: ShareMove[]) =>
  atomicWriteFile(join(await localStateDir(workspace), QUEUE), JSON.stringify(queue));

/**
 * Follows recorded moves. One that can't be followed stays recorded and waits for the home's next good sync, whatever
 * failed. If it fails again then, with the home open and its server just there, `report` tells the person.
 */
export function createWorkspaceShareMoves<Operation extends { workspace: LocalStateWorkspace }>(
  /** Runs work in the open home. */
  withHome: <Result>(
    workspaceId: string,
    work: (operation: Operation) => Result | Promise<Result>,
  ) => Promise<Result>,
  follow: (operation: Operation, move: ShareMove) => Promise<void>,
  report: (
    workspace: LocalStateWorkspace,
    failure: { error: unknown } | null,
  ) => void | Promise<void>,
  /** Asks the home's sync to pull soon. */
  pull: (workspaceId: string) => void,
) {
  const running = new Map<string, Promise<void>>();
  const waiting = new Set<string>();
  /** Runs work while the home is still the one that opened as `opened`. */
  const inHome = (opened: LocalStateWorkspace, work: (operation: Operation) => unknown) =>
    withHome(opened.workspaceId, (operation) => {
      if (operation.workspace.attachmentId !== opened.attachmentId)
        throw new Error("This workspace was closed. Open it again.");
      return work(operation);
    });
  const run = (workspace: LocalStateWorkspace, tell: boolean): Promise<void> => {
    const { rootPath: root, workspaceId } = workspace;
    const active = running.get(root);
    if (active) return active;
    const locked = <T>(work: () => Promise<T>) =>
      withExclusiveWorkspaceOperation(root, work, { markOnSuccess: false });
    const pending = (async () => {
      for (;;) {
        const next = await locked(async () => {
          const queue = await readQueue(workspace);
          let [move] = queue;
          if (!move) {
            waiting.delete(workspaceId);
            await report(workspace, null);
            running.delete(root);
            return null;
          }
          const { from, sequence } = move;
          const via: string[] = [];
          for (const next of queue.slice(1)) {
            if (move.to !== next.from || (await hasStoredPath(root, move.to))) break;
            via.push(move.to);
            move = next;
          }
          const matches =
            (from === move.to || !(await hasStoredPath(root, from))) &&
            JSON.stringify(await movedFiles(root, move.to)) === JSON.stringify(move.files);
          return {
            move: { ...move, from, sequence, ...(via.length ? { via } : {}) },
            count: matches ? via.length + 1 : 1,
            matches,
          };
        });
        if (!next) return;
        if (next.matches) await inHome(workspace, (operation) => follow(operation, next.move));
        await locked(async () => {
          const queue = await readQueue(workspace);
          await writeQueue(workspace, queue.slice(next.count));
        });
      }
    })()
      .catch(async (error: unknown) => {
        waiting.add(workspaceId);
        // A try in a home that closed meanwhile says nothing about the move.
        const open = inHome(workspace, () => currentLocalStateOpen(workspace));
        if (await open.catch(() => null)) {
          if (!tell) pull(workspaceId);
          else if (waiting.delete(workspaceId)) await report(workspace, { error });
        }
        throw error;
      })
      .finally(() => {
        if (running.get(root) === pending) running.delete(root);
      });
    running.set(root, pending);
    return pending;
  };
  const start = async (workspaceId: string, tell: boolean) =>
    run(await withHome(workspaceId, ({ workspace }) => workspace), tell);
  const resume = (workspaceId: string) => start(workspaceId, false).catch(() => undefined);
  /** After a good sync of the home. `recovered`: the one before it failed. */
  const synced = async (workspaceId: string, recovered: boolean) =>
    recovered || waiting.has(workspaceId)
      ? start(workspaceId, true).catch(() => undefined)
      : undefined;
  /** For a person, so it rejects with what failed. */
  const retry = ({ workspaceId }: { workspaceId: string }) => start(workspaceId, true);
  const record: RecordShareMove = async (workspace, from, to) => {
    if (!isShareablePath(from) || !isShareablePath(to)) return;
    const files = await movedFiles(workspace.rootPath, from, to);
    if (files === null) throw new Error(sharingWords.appLinkMoveTooLarge(MAX_MOVED_FILES));
    if (!files.length) return;
    const queue = await readQueue(workspace);
    queue.push({ sequence: (queue.at(-1)?.sequence ?? 0) + 1, from, to, files });
    await writeQueue(workspace, queue);
    return () => resume(workspace.workspaceId);
  };
  const pending = async (workspace: LocalStateWorkspace) => (await readQueue(workspace)).length > 0;
  return { record, resume, synced, retry, pending };
}
