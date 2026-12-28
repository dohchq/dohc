import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  isWorkCard,
  isDecisionCard,
  Layout,
  marker,
  print,
  type Card,
} from "@dohc/workspace-contracts/canvas";
import type {
  WorkReferenceResolution,
  WorkTargetInput,
} from "@dohc/workspace-engine-client/daemon";
import type { CopiedCollection } from "../ipc/workspaceCopyOperations";
import { errorMessage } from "./workspaceError";
import {
  assertSeparateDestination,
  automationsSwitchedOff,
  changedWhileCopying,
  copySourceFiles,
  readCopySource,
  WorkspaceCopyStoppedError,
  type CopySource,
} from "./copyWorkspaceFiles";
import {
  copiedCollection,
  namesCollection,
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
  /** Null when the folder isn't this workspace's any more, or its drive gives folders no identity. */
  folderIdentity(workspace: CreatedWorkspace): Promise<string | null>;
  /** Keeps every other window from listing the folder. Throws when one already did. */
  reserve(workspace: CreatedWorkspace): ReservedWorkspace;
}

export interface ReservedWorkspace {
  /** Lists the finished workspace. */
  register(): void;
  /** Lets the folder go unlisted. Throws when dohc lists it after all. */
  release(): Promise<void>;
}

export interface WorkspaceCopyReport {
  workspace: CreatedWorkspace;
  files: number;
  canvases: number;
  collections: CopiedCollection[];
  collectionsLeft: CollectionLeft[];
  /** Automation files that came along, all switched off. */
  automationsOff: string[];
  automationsLeft: string[];
  /** Canvases dohc couldn't read, or whose folder holds another canvas's layout. */
  canvasesLeft: string[];
  /** Widgets whose work stayed behind. */
  widgetsLeft: number;
  leftOut: CopySource["leftOut"];
}

/** The canvases that come along and the ones dohc can't read. A deleted one is neither. */
export async function readCanvases(
  rootPath: string,
  source: Pick<CopySource, "canvases">,
): Promise<{ coming: { path: string; layout: Layout }[]; left: string[] }> {
  const coming: { path: string; layout: Layout }[] = [];
  const left: string[] = [];
  for (const path of source.canvases) {
    try {
      const layout = Layout.parse(JSON.parse(await readFile(join(rootPath, path), "utf8")));
      // A canvas folder copied by hand still holds the first one's layout, and dohc doesn't show it.
      if (marker(layout.id) !== path) left.push(path);
      else if (!layout.deleted) coming.push({ path, layout });
    } catch {
      left.push(path);
    }
  }
  return { coming, left };
}

/** The automation files that come along, switched off, and the ones that stay. */
export async function readAutomations(
  rootPath: string,
  source: Pick<CopySource, "automations">,
): Promise<{ coming: { path: string; text: string }[]; left: string[] }> {
  const coming: { path: string; text: string }[] = [];
  const left: string[] = [];
  for (const path of source.automations) {
    const text = automationsSwitchedOff(await readFile(join(rootPath, path), "utf8"));
    if (text === null) left.push(path);
    else coming.push({ path, text });
  }
  return { coming, left };
}

/** Removes a copied file only while it is still the one dohc wrote, in the folder dohc made. */
async function removeCopied(to: string, path: string, text: string): Promise<void> {
  const file = join(to, path);
  const now = await Promise.all([realpath(to), realpath(dirname(file)), readFile(file, "utf8")])
    // A folder swapped for a link would lead to someone else's files, such as the old workspace's.
    .then(([root, parent, found]) => parent === join(root, dirname(path)) && found === text)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  if (now === null) return;
  if (!now)
    throw new WorkspaceCopyStoppedError(
      `${path} changed in the new folder while dohc was copying.`,
    );
  await rm(file);
}

/** Two canvases can carry the same Room name, and a workspace can't. */
async function createRoom(engine: UnlistedWorkspaceEngine, layout: Layout, folderPath: string) {
  const { channelName } = layout;
  try {
    return { channelName, roomId: await engine.createRoom({ name: channelName, folderPath }) };
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "channel-exists") throw error;
    // The engine keeps some names for itself, so this one never comes from the title.
    const name = `Canvas ${layout.id}`;
    return { channelName: name, roomId: await engine.createRoom({ name, folderPath }) };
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
    case "documentRecord":
      return { kind: target.kind, recordId: target.recordId };
    // A canvas shows no other kind.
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
  input: { rootPath: string; destination: string; signal?: AbortSignal },
): Promise<WorkspaceCopyReport> {
  const { rootPath, signal } = input;
  const leave = new Set<string>();
  await host.assertCopyable();
  await assertSeparateDestination(input.destination, host.workspaceRoots());
  // Finds an unreadable folder or policy before any note is closed.
  await readCopySource(rootPath, { leave, signal });
  signal?.throwIfAborted();
  const release = await host.holdNotes();
  let created: { workspace: CreatedWorkspace; folder: string } | null = null;
  let reserved: ReservedWorkspace | null = null;
  const assertStillThere = async ({ workspace, folder }: NonNullable<typeof created>) => {
    if ((await host.folderIdentity(workspace).catch(() => null)) !== folder)
      throw new WorkspaceCopyStoppedError(
        "The new folder was moved or replaced while dohc was copying.",
      );
  };
  try {
    const { workspace, fresh } = await host.createFolder(input.destination);
    if (!fresh)
      throw new WorkspaceCopyStoppedError(
        "That folder already has something in it. Choose a new folder.",
      );
    if (fresh.folder === null)
      throw new WorkspaceCopyStoppedError(
        "dohc can't copy to that drive, because it can't tell if a folder there is replaced. Choose a folder on another drive.",
      );
    created = { workspace, folder: fresh.folder };
    reserved = host.reserve(workspace);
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
    const copied = await copySourceFiles(rootPath, to, source, { leave, signal });
    // Its records belong to the text that was read before the files were copied.
    for (const { files } of plan.coming)
      for (const [path, text] of files)
        if ((await readFile(join(to, path), "utf8")) !== text) throw changedWhileCopying(path);
    const expected = new Set(plan.coming.flatMap(({ files }) => [...files.keys()]));
    for (const { path } of source.files)
      if (!expected.has(path) && (await namesCollection(to, path))) throw changedWhileCopying(path);
    // Read after the old files were hashed, so a later change to one still stops the copy.
    const canvases = await readCanvases(rootPath, source);
    const automations = await readAutomations(rootPath, source);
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
      automationsOff: automations.coming.map((file) => file.path),
      automationsLeft: automations.left,
      canvasesLeft: canvases.left,
      widgetsLeft: 0,
      leftOut: source.leftOut,
    };
    for (const { path, text } of automations.coming) await put(path, text);
    const engine = await host.open(workspace);
    try {
      const came = new Set(source.files.map((file) => file.path));
      const started: (Pick<CollectionComing, "savedAtMs"> & { collection: CollectionComing })[] =
        [];
      const failed: CollectionComing[] = [];
      for (const collection of plan.coming) {
        try {
          const { start, savedAtMs } = await collection.start(signal);
          await engine.startCollection({ ...start, ...(signal ? { signal } : {}) });
          started.push({ collection, savedAtMs });
        } catch {
          signal?.throwIfAborted();
          failed.push(collection);
        }
      }
      // Without its records, a Collection's files would look like the Collection.
      const used = new Set(started.flatMap(({ collection }) => [...collection.files.keys()]));
      for (const { name, files } of failed) {
        report.collectionsLeft.push({ name, reason: "failed" });
        for (const [path, text] of files) {
          if (used.has(path) || !came.delete(path)) continue;
          // A folder that took this one's place can hold someone's own files at the same paths.
          await assertStillThere(created);
          await removeCopied(to, path, text);
        }
      }
      report.collections = started.map(({ collection, savedAtMs }) => ({
        ...copiedCollection(collection),
        savedAtMs,
      }));
      report.files = came.size;
      const collections = new Set(started.map(({ collection }) => collection.datasetId));
      await engine.index(signal);
      for (const { path, layout } of canvases.coming) {
        signal?.throwIfAborted();
        const cards: Card[] = [];
        for (const card of layout.cards) {
          if (isDecisionCard(card)) {
            // The copy starts a new Room without the original poll.
            report.widgetsLeft += 1;
            continue;
          }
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
        const room = await createRoom(engine, layout, dirname(path));
        await put(path, print({ ...layout, ...room, cards }));
        report.canvases += 1;
      }
      await engine.index(signal);
    } finally {
      await engine.close();
    }
    // Rereading a large folder takes a while, so what else must still hold is asked after it.
    await copied.assertUnchanged();
    await host.assertCopyable();
    await assertSeparateDestination(to, host.workspaceRoots());
    await assertStillThere(created);
    signal?.throwIfAborted();
    reserved.register();
    return report;
  } catch (error) {
    if (created === null) throw error;
    await reserved?.release().catch(() => undefined);
    // Someone can open this folder or work in it at any time, so dohc never says it's safe to delete.
    throw new WorkspaceCopyStoppedError(
      `${errorMessage(error)} dohc was copying into ${created.workspace.rootPath}. Check that folder before you delete anything in it.`,
      { cause: error },
    );
  } finally {
    release();
  }
}
