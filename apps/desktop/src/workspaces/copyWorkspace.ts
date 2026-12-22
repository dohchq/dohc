import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isWorkCard, Layout, print, type Card } from "@dohc/workspace-contracts/canvas";
import type {
  WorkReferenceResolution,
  WorkTargetInput,
} from "@dohc/workspace-engine-client/daemon";
import { errorMessage } from "./workspaceError";
import {
  assertSeparateDestination,
  automationsSwitchedOff,
  copySourceFiles,
  readCopySource,
  WorkspaceCopyStoppedError,
  type CopySource,
} from "./copyWorkspaceFiles";
import {
  planCollections,
  type CollectionComing,
  type CollectionLeft,
  type CollectionSource,
  type CollectionStart,
} from "./copyWorkspaceCollections";
import type { CreatedWorkspace, FreshWorkspaceFolder } from "./createWorkspaceFolder";

/** The new workspace's engine, open before dohc lists the workspace. */
export interface UnlistedWorkspaceEngine {
  /** Records every file in the folder now. */
  index(signal?: AbortSignal): Promise<void>;
  /** Keeps a Collection in the new workspace, with these records. */
  startCollection(input: CollectionStart & { signal?: AbortSignal }): Promise<void>;
  createRoom(input: { name: string; folderPath: string }): Promise<string>;
  /** Null when the new workspace doesn't have the target. */
  makeReference(target: WorkTargetInput): Promise<string | null>;
  close(): Promise<void>;
}

export interface WorkspaceCopyHost {
  /** Throws unless this workspace may be copied now: owned, on Main, with no agent running. */
  assertCopyable(): Promise<void>;
  /** Saves open notes and keeps new ones from opening until released. */
  holdNotes(): Promise<() => void>;
  /** Every workspace and received share on this computer. */
  workspaceRoots(): readonly string[];
  createFolder(
    rootPath: string,
  ): Promise<{ workspace: CreatedWorkspace; fresh: FreshWorkspaceFolder | null }>;
  /** The old workspace's Collections, read only from this computer. */
  collections: CollectionSource;
  resolveReference(reference: string): Promise<WorkReferenceResolution>;
  open(workspace: CreatedWorkspace): Promise<UnlistedWorkspaceEngine>;
  /** Lists the finished workspace. */
  register(workspace: CreatedWorkspace): void;
}

export interface WorkspaceCopyReport {
  workspace: CreatedWorkspace;
  files: number;
  canvases: number;
  collections: Omit<CollectionComing, "start" | "files" | "datasetId">[];
  collectionsLeft: CollectionLeft[];
  /** Automation files that came along, all switched off. */
  automationsOff: string[];
  automationsLeft: string[];
  /** Canvases dohc couldn't read. */
  canvasesLeft: string[];
  /** Widgets whose work stayed behind. */
  widgetsLeft: number;
  leftOut: CopySource["leftOut"];
}

function readLayout(text: string): Layout | null {
  try {
    return Layout.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

function targetInCopy(
  found: WorkReferenceResolution,
  copied: ReadonlySet<string>,
  collections: ReadonlySet<string>,
): WorkTargetInput | null {
  if (found.status !== "found") return null;
  const { target, path } = found;
  // The engine doesn't check these. A Collection keeps its id and its records keep theirs.
  if (target.kind === "transactionalCollection" || target.kind === "transactionalRecord")
    return collections.has(target.datasetId) ? target : null;
  if (found.state !== "live") return null;
  if (path === undefined || !copied.has(path)) return null;
  switch (target.kind) {
    case "file":
    case "app":
      return { kind: target.kind, path };
    case "documentCollection":
      return { kind: target.kind, path };
    case "documentRecord":
      return { kind: target.kind, recordId: target.recordId };
    default:
      return null;
  }
}

/**
 * Copies a workspace's current work into a new one that has never synced. The
 * old workspace keeps everything, and no server is asked. The copy is listed
 * only after every step finished and the old folder still matches it.
 */
export async function copyWorkspace(
  host: WorkspaceCopyHost,
  input: { rootPath: string; destination: string; signal?: AbortSignal; onFile?: () => void },
): Promise<WorkspaceCopyReport> {
  const { rootPath, signal } = input;
  const leave = new Set<string>();
  await host.assertCopyable();
  await assertSeparateDestination(input.destination, host.workspaceRoots());
  // Finds an unreadable folder or policy before any note is closed.
  await readCopySource(rootPath, { leave, signal });
  signal?.throwIfAborted();
  const release = await host.holdNotes();
  let created: CreatedWorkspace | null = null;
  try {
    const { workspace, fresh } = await host.createFolder(input.destination);
    if (!fresh)
      throw new WorkspaceCopyStoppedError(
        "That folder already has something in it. Choose a new folder.",
      );
    created = workspace;
    const to = workspace.rootPath;
    // The folder's real place is known only now.
    await assertSeparateDestination(to, host.workspaceRoots());
    const source = await readCopySource(rootPath, { leave, signal });
    const plan = await planCollections(
      rootPath,
      source.files.map((file) => file.path),
      host.collections,
      signal,
    );
    for (const path of plan.leave) leave.add(path);
    source.files = source.files.filter((file) => !leave.has(file.path));
    const copied = await copySourceFiles(rootPath, to, source, {
      leave,
      signal,
      ...(input.onFile ? { onFile: input.onFile } : {}),
    });
    const put = async (path: string, text: string) => {
      await mkdir(join(to, dirname(path)), { recursive: true });
      await writeFile(join(to, path), text, { flag: "wx" });
    };
    const report: WorkspaceCopyReport = {
      workspace,
      files: 0,
      canvases: 0,
      collections: [],
      collectionsLeft: plan.left,
      automationsOff: [],
      automationsLeft: [],
      canvasesLeft: [],
      widgetsLeft: 0,
      leftOut: source.leftOut,
    };
    for (const path of source.automations) {
      const text = automationsSwitchedOff(await readFile(join(rootPath, path), "utf8"));
      if (text === null) report.automationsLeft.push(path);
      else {
        await put(path, text);
        report.automationsOff.push(path);
      }
    }
    const engine = await host.open(workspace);
    try {
      const came = new Set(source.files.map((file) => file.path));
      const started: CollectionComing[] = [];
      const failed: CollectionComing[] = [];
      for (const collection of plan.coming) {
        try {
          const start = await collection.start(signal);
          await engine.startCollection({ ...start, ...(signal ? { signal } : {}) });
          started.push(collection);
        } catch {
          signal?.throwIfAborted();
          failed.push(collection);
        }
      }
      // Without its records, a Collection's files would look like the Collection.
      const used = new Set(started.flatMap((collection) => collection.files));
      for (const { name, files } of failed) {
        report.collectionsLeft.push({ name, reason: "failed" });
        for (const path of files)
          if (!used.has(path) && came.delete(path)) await rm(join(to, path));
      }
      report.collections = started.map(({ name, savedAtMs, unsent, mayHaveFiles }) => ({
        name,
        savedAtMs,
        unsent,
        mayHaveFiles,
      }));
      report.files = came.size;
      const collections = new Set(started.map((collection) => collection.datasetId));
      await engine.index(signal);
      for (const path of source.canvases) {
        signal?.throwIfAborted();
        const layout = readLayout(await readFile(join(rootPath, path), "utf8"));
        if (layout === null) {
          report.canvasesLeft.push(path);
          continue;
        }
        if (layout.deleted) continue;
        const cards: Card[] = [];
        for (const card of layout.cards) {
          if (card.reference === "room" || !isWorkCard(card)) {
            cards.push(card);
            continue;
          }
          const target = targetInCopy(
            await host.resolveReference(card.reference),
            came,
            collections,
          );
          const reference = target && (await engine.makeReference(target));
          if (reference) cards.push({ ...card, reference } as Card);
          else report.widgetsLeft += 1;
        }
        const roomId = await engine.createRoom({
          name: layout.channelName,
          folderPath: dirname(path),
        });
        await put(path, print({ ...layout, roomId, cards }));
        report.canvases += 1;
      }
      await engine.index(signal);
    } finally {
      await engine.close();
    }
    await host.assertCopyable();
    await copied.assertUnchanged();
    signal?.throwIfAborted();
    host.register(workspace);
    return report;
  } catch (error) {
    if (created === null) throw error;
    throw new WorkspaceCopyStoppedError(
      `${errorMessage(error)} The unfinished copy is in ${created.rootPath}. dohc doesn't list it, and you can delete it.`,
      { cause: error },
    );
  } finally {
    release();
  }
}
