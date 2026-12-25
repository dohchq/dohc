import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
  PRIVATE_COPY_LISTED_FILES,
  type PrivateCopyCreateInput,
  type PrivateCopyCreateResult,
  type PrivateCopyFinishInput,
  type PrivateCopyFinishResult,
  type PrivateCopyInput,
  type PrivateCopyLastMerge,
  type PrivateCopyListResult,
  type PrivateCopyMergeAnswer,
  type PrivateCopyMergeResult,
  type PrivateCopyRecords,
  type PrivateCopyRefusal,
  type PrivateCopyResolveInput,
  type PrivateCopyResolveResult,
  type PrivateCopyReviewResult,
  type PrivateCopyUpdateResult,
} from "@dohc/workspace-contracts/private-copy";
import type { MomentWriteAuthor } from "@dohc/workspace-contracts/engine";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { WorkspaceFolderRefusalError } from "@dohc/workspace-core";
import { z } from "zod";
import { atomicWriteFile } from "../atomicReplaceFile";
import { runInKeyedLane } from "../keyedLane";
import { isInsideOrUnknown } from "../security/pathContainment";
import { abortable } from "../window/browserSessionControl";
import {
  assertSeparateDestination,
  readCopySource,
  WorkspaceCopyStoppedError,
  type CopySource,
} from "./copyWorkspaceFiles";
import {
  canonicalWorkspaceRoot,
  workspaceIdIn,
  type CreatedWorkspace,
} from "./createWorkspaceFolder";
import {
  ApprovedFilesChangedError,
  catchUp,
  changesIn,
  filesOnDisk,
  MergeStoppedError,
  recordMerged,
  seedCopy,
  settleConflict,
  startBase,
  staysBehind,
  stepsTogether,
  workIn,
  type ApprovedFiles,
  type CopyConflict,
  type CopyStep,
  type OpenCopy,
  type OpenFolder,
} from "./privateCopyFiles";
import { takeRecords, type WorkspaceCollections } from "./privateCopyRecords";
import {
  changeOf,
  type AskedMerge,
  type PrivateCopyReviews,
  type WaitingMerge,
} from "./privateCopyReviews";
import {
  copiesFolderOf,
  fillFolderFor,
  fitsToolRules,
  moveIntoPlace,
  newCopyFolder,
} from "./privateCopyFolder";
import type { LocalStateWorkspace } from "./workspaceLocalState";
import { folderAround } from "./workspaceRootIdentity";

// Private copies on this computer: which ones exist, and what dohc copy does
// with them. privateCopyFiles.ts moves the files. A copy isn't a listed
// workspace, so it never opens in a window, syncs, or runs automations. Its
// engine is open only while a command works in it.

const Unmerged = z.enum(["declined", "changed", "stopped", "failed"]);
const Row = z.object({
  // The new folder's own workspace id.
  id: z.string().min(1),
  name: z.string().min(1),
  workspaceId: z.string().min(1),
  workspaceName: z.string().min(1),
  rootPath: z.string().min(1),
  // Null until every file is in and the copy can be used.
  baseVersionId: z.string().min(1).nullable(),
  createdAtMs: z.number().int().nonnegative(),
  // Someone chose to leave the records out.
  empty: z.literal(true).optional(),
  // Set while a merge writes, so one that dohc never finished is known.
  merging: z.literal(true).optional(),
  // The last time dohc asked a person about a merge, and what they answered.
  asked: z
    .object({
      atMs: z.number().int().nonnegative(),
      answer: z
        .discriminatedUnion("state", [
          z.object({ state: z.literal("merged"), files: z.number(), leftOut: z.number() }),
          z.object({ state: Unmerged, reason: z.string().min(1) }),
        ])
        .optional(),
    })
    .optional(),
  // What the last update found both changed, until someone chooses.
  conflicts: z
    .array(
      z.object({
        path: z.string().min(1),
        workspace: z.string().min(1).nullable(),
        copy: z.string().min(1).nullable(),
      }),
    )
    .optional(),
});
type Row = z.infer<typeof Row>;
type ReadyRow = Row & { baseVersionId: string };
type KeptAnswer = NonNullable<NonNullable<Row["asked"]>["answer"]>;
type Changes = Awaited<ReturnType<typeof changesIn>>;
/** What dohc asked a person about, and the folder it named. */
type Asked = { steps: readonly CopyStep[]; workspaceFolder: string };
const Rows = z.object({ version: z.literal(1), copies: z.array(Row) });

/** The workspace a copy came from, open in dohc. */
export interface CopiedWorkspace {
  workspaceId: string;
  name: string;
  rootPath: string;
  read<T>(work: (engine: VersionedLiveAdapter) => Promise<T>): Promise<T>;
  collections(): Promise<WorkspaceCollections>;
  /** Writes approved files once the windows showing it saved their edits. */
  write(approved: ApprovedFiles): Promise<void>;
}

/** Where a command ran: its folder, and the listed workspace around it. */
export interface CopyCaller {
  cwd: string;
  workspaceId: string | null;
  /** The workspace of the run dohc started, when that is who calls. */
  runIn?: string;
}

export interface PrivateCopiesDependencies {
  /** The list of copies, in dohc's own state folder. */
  file(): string;
  /** Opens a workspace the caller owns. Throws WorkspaceCopyStoppedError with why it can't. */
  workspace(workspaceId: string): Promise<CopiedWorkspace>;
  /** What the workspace is called now, or null when dohc no longer lists it. */
  workspaceName(workspaceId: string): string | null;
  workspaceRoots(): readonly string[];
  /** The folder that holds every workspace's copies. */
  copiesHome(): string;
  /** dohc's own folder, which no run may write in. */
  stateDir(): string;
  createFolder(rootPath: string): Promise<CreatedWorkspace>;
  /** Which folder is there, while it's still the one dohc made for this copy and may be moved. */
  copyFolder(copy: { workspaceId: string; rootPath: string }): Promise<string | null>;
  /** Runs work in a folder's own engine, then closes it. */
  openFolder<T>(
    copy: { workspaceId: string; rootPath: string },
    work: (engine: VersionedLiveAdapter, folder: LocalStateWorkspace) => Promise<T>,
  ): Promise<T>;
  /** Where a person answers. Nothing on the command line can. */
  reviews: Pick<PrivateCopyReviews, "ask" | "remind" | "waitingSince">;
  person(): Promise<MomentWriteAuthor>;
  trashItem(path: string): Promise<void>;
  now(): number;
}

export type PrivateCopies = ReturnType<typeof createPrivateCopies>;

/** Where a run may work in its workspace's private copies. */
export interface RunCopies {
  /** The real path of the folder they are in. */
  folder: string;
  /** The folders in it now, for a tool that needs a rule for each. */
  copies: string[];
}
export interface RunCopiesOptions {
  /** How many folders a tool that needs the folder made, and a rule for each in it, takes. */
  eachUpTo?: number;
}

class Refused extends Error {
  constructor(readonly answer: PrivateCopyRefusal) {
    super(answer.reason);
  }
}
const refuse = (code: PrivateCopyRefusal["code"], reason: string, paths?: string[]) =>
  new Refused({ ok: false, code, reason, ...(paths && { paths: listed(paths) }) });

const pathsOf = (conflicts: readonly CopyConflict[] = []) =>
  conflicts.map(({ path }) => path).sort();
const listed = <T>(values: readonly T[]) => values.slice(0, PRIVATE_COPY_LISTED_FILES);
const counted = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;
const keptAnswer = (given: PrivateCopyMergeAnswer): KeptAnswer =>
  given.ok
    ? { state: "merged", files: given.changesTotal, leftOut: given.notApprovedTotal }
    : { state: Unmerged.catch("failed").parse(given.code), reason: given.reason };
const inPathOrder = (steps: readonly CopyStep[]) =>
  steps.map(changeOf).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

export function createPrivateCopies(dependencies: PrivateCopiesDependencies) {
  const lanes = new Map<string, Promise<void>>();
  let loaded: Promise<Row[]> | null = null;

  const rows = () =>
    (loaded ??= readFile(dependencies.file(), "utf8")
      .then(
        (text) => Rows.parse(JSON.parse(text)).copies,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        },
      )
      .catch((error: unknown) => {
        // Read it again next time. Never write over a list dohc can't read.
        loaded = null;
        throw new Error(`dohc can't read its list of private copies in ${dependencies.file()}.`, {
          cause: error,
        });
      }));

  const change = (update: (current: Row[]) => Row[]) =>
    runInKeyedLane(lanes, "list", async () => {
      const next = update(await rows());
      await atomicWriteFile(
        dependencies.file(),
        `${JSON.stringify({ version: 1, copies: next }, null, 2)}\n`,
      );
      loaded = Promise.resolve(next);
    });
  const patch = (id: string, fields: Partial<Row>) =>
    change((current) => current.map((row) => (row.id === id ? { ...row, ...fields } : row)));
  const forget = (id: string) => change((current) => current.filter((row) => row.id !== id));

  // People rename a workspace after copying it.
  const workspaceOf = (row: Row) =>
    dependencies.workspaceName(row.workspaceId) ?? row.workspaceName;

  const around = async (path: string): Promise<Row | null> => folderAround(path, await rows());
  // Whether a folder on disk is, or is inside, the first one. Not when either is gone.
  const holds = async (folder: string, inside: string): Promise<boolean> => {
    const [outer, inner] = await Promise.all(
      [folder, inside].map((path) => realpath(path).catch(() => null)),
    );
    return !!outer && !!inner && isInsideOrUnknown(outer, inner);
  };

  // The workspace a command speaks for. It reaches only that one's copies. The
  // folder may hold a workspace dohc no longer lists, or a copy someone moved:
  // both keep their id. Null outside every workspace.
  async function speaksFor(caller: CopyCaller): Promise<string | null> {
    // A run works for one workspace, whatever folder its commands start in.
    if (caller.runIn !== undefined) return caller.runIn;
    const listed = (await around(caller.cwd))?.workspaceId ?? caller.workspaceId;
    if (listed !== null) return listed;
    const folder = await realpath(caller.cwd).catch(() => null);
    // A client's settings can still name a folder someone moved since. dohc
    // can't tell which workspace that was.
    if (folder === null || !(await stat(folder)).isDirectory())
      throw refuse(
        "not-found",
        `${caller.cwd} isn't a folder anymore. Run this in the workspace's folder or in the copy's.`,
      );
    for (let at = folder; ; at = dirname(at)) {
      const id = await workspaceIdIn(at);
      if (id !== null) return (await rows()).find((row) => row.id === id)?.workspaceId ?? id;
      if (dirname(at) === at) return null;
    }
  }

  // The copy a command means: the one it ran in, or one by name.
  async function find(name: string | undefined, caller: CopyCaller): Promise<Row> {
    if (name === undefined) {
      const here = await around(caller.cwd);
      if (here && (caller.runIn ?? here.workspaceId) === here.workspaceId) return here;
      throw refuse("not-found", "Name a copy, or run this in a copy's folder.");
    }
    const from = await speaksFor(caller);
    const found = (await rows()).filter(
      (row) =>
        row.name.toLowerCase() === name.toLowerCase() &&
        (from === null || row.workspaceId === from),
    );
    if (found.length === 1) return found[0]!;
    throw found.length === 0
      ? refuse(
          "not-found",
          `${from === null ? `No private copy is named ${name}.` : `This workspace has no private copy named ${name}.`} List the copies to see their names.`,
        )
      : refuse(
          "not-found",
          `More than one workspace has a copy named ${name}. Run this in the workspace's folder or in the copy's.`,
        );
  }

  function ready(row: Row): asserts row is ReadyRow {
    if (row.baseVersionId === null)
      throw refuse(
        "failed",
        `dohc stopped while making ${row.name}. Finish it with discard, then create it again.`,
      );
  }

  // Turns the refusals above into answers.
  async function answering<T>(work: () => Promise<T>): Promise<T | PrivateCopyRefusal> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof Refused) return error.answer;
      if (error instanceof WorkspaceCopyStoppedError)
        return { ok: false, code: "workspace", reason: error.message };
      throw error;
    }
  }
  // Everything but the list runs one at a time per copy.
  const alone = <T>(id: string, work: (row: Row) => Promise<T>): Promise<T> =>
    runInKeyedLane(lanes, id, async () => {
      const row = (await rows()).find((current) => current.id === id);
      if (!row) throw refuse("not-found", "This copy is finished.");
      return work(row);
    });
  const inCopy = <T>(
    input: PrivateCopyInput,
    caller: CopyCaller,
    work: (row: Row) => Promise<T>,
  ): Promise<T | PrivateCopyRefusal> =>
    answering(async () => alone((await find(input.name, caller)).id, work));

  // Null too when dohc can't tell: something else is in the folder's place.
  const copyFolder = (folder: { workspaceId: string; rootPath: string }) =>
    dependencies.copyFolder(folder).catch(() => null);
  // The folder's path may lead to another folder by now, so look once more.
  async function trash(
    folder: { workspaceId: string; rootPath: string },
    identity: string | null,
  ): Promise<void> {
    if (identity === null || (await copyFolder(folder)) !== identity)
      throw refuse(
        "failed",
        `Another folder took the place of ${folder.rootPath}. dohc left it alone.`,
      );
    await dependencies.trashItem(folder.rootPath);
  }

  const inFolder = async <T>(
    row: Row,
    work: (copy: OpenCopy, folder: LocalStateWorkspace) => Promise<T>,
  ): Promise<T> => {
    ready(row);
    const folder = { workspaceId: row.id, rootPath: row.rootPath };
    if ((await copyFolder(folder)) === null)
      throw refuse(
        "failed",
        `${row.rootPath} isn't the folder dohc made for ${row.name}. Put it back, or finish the copy with discard.`,
      );
    return dependencies.openFolder(folder, (engine, opened) =>
      work({ ...folder, engine, baseVersionId: row.baseVersionId }, opened),
    );
  };

  async function beside<T>(row: Row, work: (workspace: OpenFolder) => Promise<T>): Promise<T> {
    const { workspaceId, rootPath, read } = await dependencies.workspace(row.workspaceId);
    return read((engine) => work({ engine, workspaceId, rootPath }));
  }
  const keepConflicts = (row: Row, conflicts: CopyConflict[]) =>
    patch(row.id, { conflicts: conflicts.length > 0 ? conflicts : undefined });
  async function update(row: Row, copy: OpenCopy) {
    const done = await beside(row, (workspace) => catchUp(copy, workspace));
    if (done.conflicts.length > 0 || row.conflicts) await keepConflicts(row, done.conflicts);
    return { ...done, conflicts: pathsOf(done.conflicts) };
  }

  const merged = (
    row: Row,
    { notMerged }: Changes,
    asked: readonly CopyStep[],
    chosen: readonly CopyStep[],
  ) => {
    const left = asked.filter((step) => !chosen.includes(step)).map(({ path }) => path);
    const notApproved = [...new Set(left)].sort();
    return {
      ok: true as const,
      outcome: "merged" as const,
      name: row.name,
      workspace: workspaceOf(row),
      changes: listed(inPathOrder(chosen)),
      changesTotal: chosen.length,
      notApproved: listed(notApproved),
      notApprovedTotal: notApproved.length,
      notMerged: listed(notMerged),
    };
  };

  // What a run hears once a person can answer, or the answer if they did.
  async function heard(
    row: Row,
    { steps, notMerged, open, answer }: Pick<WaitingMerge, "steps" | "notMerged"> & AskedMerge,
  ): Promise<PrivateCopyMergeResult> {
    if (!(await open)) return answer;
    return {
      ok: true,
      outcome: "asked",
      message: `dohc asked the person at this computer about ${counted(steps.length)} in ${row.name}. Nothing is merged yet.`,
      name: row.name,
      workspace: workspaceOf(row),
      asked: listed(inPathOrder(steps)),
      askedTotal: steps.length,
      notMerged: listed(notMerged),
    };
  }
  function lastMerge({ id, asked }: Row): { lastMerge?: PrivateCopyLastMerge } {
    const waitingSince = dependencies.reviews.waitingSince(id);
    if (waitingSince !== null) return { lastMerge: { askedAtMs: waitingSince, state: "waiting" } };
    if (!asked) return {};
    return { lastMerge: { askedAtMs: asked.atMs, ...(asked.answer ?? { state: "unknown" }) } };
  }

  // Writes what a person approved, once each of those files is still what they
  // saw. Work may go on in the copy's other files.
  const write = (row: Row, asked: Asked, chosen: readonly CopyStep[]) =>
    inFolder(row, async (copy) => {
      const workspace = await dependencies.workspace(row.workspaceId);
      if (workspace.rootPath !== asked.workspaceFolder)
        throw refuse(
          "changed",
          `The workspace moved to ${workspace.rootPath} after dohc asked about ${row.name}, so nothing was merged. Merge again to review it.`,
        );
      const now = await beside(row, (folder) => changesIn(copy, folder));
      const key = (step: CopyStep) => JSON.stringify(step);
      const picked = new Set(chosen.map(key));
      const current = new Set(now.steps.map(key));
      // Work since then may need one of these files to merge with another.
      const together = stepsTogether(now.steps);
      const groups = new Set(together.filter((_, index) => picked.has(key(now.steps[index]!))));
      const changed = new Set(
        [
          ...chosen.filter((step) => !current.has(key(step))),
          ...now.steps.filter(
            (step, index) => groups.has(together[index]!) && !picked.has(key(step)),
          ),
        ].map(({ path }) => path),
      );
      if (changed.size > 0)
        throw refuse(
          "changed",
          `${counted(changed.size)} changed after dohc asked about ${row.name}, so nothing was merged. Merge again to review what changed.`,
          [...changed].sort(),
        );
      // The files are in the workspace, whatever fails now.
      const record = async (steps: readonly CopyStep[]) => {
        try {
          await recordMerged(copy, steps);
          if (steps === chosen) await patch(row.id, { merging: undefined });
        } catch (error) {
          throw refuse(
            "stopped",
            `The merge wrote ${steps.length} of ${counted(chosen.length)}, then dohc could not finish: ${reason(error)} Merge again to finish it.`,
          );
        }
      };
      await patch(row.id, { merging: true });
      try {
        await workspace.write({
          steps: chosen,
          read: async ({ kind, sha256 }) => {
            const at = { workspaceId: copy.workspaceId, sha256 };
            const content = await (kind === "binary"
              ? copy.engine.readBinaryBlob(at)
              : copy.engine.readTextBlob(at));
            if (content === null) throw new Error("The copy no longer holds a file's content.");
            return content;
          },
          summary: `Merged private copy "${row.name}"`,
          correlationId: `private-copy-${randomUUID()}`,
          author: await dependencies.person(),
        });
      } catch (error) {
        if (error instanceof MergeStoppedError) {
          await record(error.done);
          throw refuse(
            "stopped",
            `The merge stopped after ${error.done.length} of ${counted(chosen.length)}: ${reason(error.cause)} Merge again to finish it.`,
          );
        }
        // This one wrote nothing. An earlier one may still be unfinished.
        if (!row.merging) await patch(row.id, { merging: undefined });
        const nothing = `Nothing was merged: ${reason(error)}`;
        if (error instanceof ApprovedFilesChangedError)
          throw refuse("changed", `${nothing} Merge again to review it.`, error.paths);
        throw refuse("failed", nothing);
      }
      await record(chosen);
      return merged(row, now, asked.steps, chosen);
    });

  /** Takes today's records into an open copy, unless it was made without them. */
  async function records(
    row: Row,
    workspace: CopiedWorkspace,
    folder: LocalStateWorkspace,
  ): Promise<PrivateCopyRecords> {
    if (row.empty) return { records: [], recordsLeftOut: [] };
    const { workspaceId, rootPath } = workspace;
    const files = await workspace.read((engine) =>
      engine.listTextFileMetadata({ workspaceId, versionId: "main" }),
    );
    const { records, recordsLeftOut } = await takeRecords(
      folder,
      {
        rootPath,
        paths: files.map(({ path }) => path),
        collections: () => workspace.collections(),
      },
      dependencies.now(),
    );
    return { records: listed(records), recordsLeftOut: listed(recordsLeftOut) };
  }

  async function make(
    workspace: CopiedWorkspace,
    { name, empty }: PrivateCopyCreateInput,
  ): Promise<PrivateCopyCreateResult> {
    const source = await readCopySource(workspace.rootPath, { leave: new Set() });
    const chosen = await newCopyFolder(
      await copiesFolderOf(dependencies.copiesHome(), workspace),
      name,
    );
    if (chosen === null)
      throw refuse("failed", `dohc can't make a folder named ${name}. Choose another name.`);
    await assertSeparateDestination(chosen, dependencies.workspaceRoots());
    const created = await dependencies.createFolder(fillFolderFor(chosen));
    const row: Row = {
      id: created.workspaceId,
      name,
      workspaceId: workspace.workspaceId,
      workspaceName: workspace.name,
      rootPath: created.rootPath,
      baseVersionId: null,
      createdAtMs: dependencies.now(),
      ...(empty && { empty }),
    };
    // Until it's ready, finish waits for it.
    return runInKeyedLane(lanes, row.id, () => fill(workspace, source, row, chosen));
  }

  async function fill(
    workspace: CopiedWorkspace,
    source: CopySource,
    row: Row,
    chosen: string,
  ): Promise<PrivateCopyCreateResult> {
    await change((current) => [...current, row]);
    let folder = { workspaceId: row.id, rootPath: row.rootPath };
    const identity = await copyFolder(folder);
    try {
      const skipped = await seedCopy(workspace.rootPath, row.rootPath, source);
      const { baseVersionId, missing, taken } = await dependencies.openFolder(
        folder,
        async (engine, opened) => {
          const baseVersionId = await startBase({ engine, workspaceId: row.id });
          await update(row, { ...folder, engine, baseVersionId });
          const missing: string[] = [];
          for (const path of skipped)
            if (!(await stat(join(row.rootPath, path)).catch(() => null))) missing.push(path);
          return { baseVersionId, missing, taken: await records(row, workspace, opened) };
        },
      );
      const moved = await moveIntoPlace(row.rootPath, chosen);
      if (moved) folder = { ...folder, rootPath: canonicalWorkspaceRoot(chosen) };
      if (!moved || (await copyFolder(folder)) !== identity)
        throw refuse("failed", `Something else took the place of ${chosen}. Try again.`);
      const { rootPath } = folder;
      await patch(row.id, { baseVersionId, rootPath });
      const leftOut = [...staysBehind(source), ...missing].sort();
      return {
        ok: true,
        name: row.name,
        workspace: workspace.name,
        folder: rootPath,
        files: source.files.length - missing.length,
        leftOut: listed(leftOut),
        leftOutTotal: leftOut.length,
        records: taken.records.map((kept) => ({
          ...kept,
          file: join(rootPath, relative(row.rootPath, kept.file)),
        })),
        recordsLeftOut: taken.recordsLeftOut,
      };
    } catch (error) {
      // The folder holds only what dohc just copied.
      await trash(folder, identity).then(
        () => forget(row.id),
        () => undefined,
      );
      throw error;
    }
  }

  return {
    /** A copy never opens as a workspace, where it would sync and run automations. */
    async refuseOpening(rootPath: string): Promise<void> {
      const current = await rows();
      if (current.length === 0) return;
      const refusal = (row: Row, holds: string) =>
        new WorkspaceFolderRefusalError(
          `This folder ${holds} ${row.name}, a private copy of ${workspaceOf(row)}. Work in it with your own tools, and use dohc copy to merge it.`,
        );
      // The folder may not exist yet, and someone may have moved a copy, which
      // keeps the id dohc gave it.
      for (let at = resolve(rootPath); ; at = dirname(at)) {
        const id = await workspaceIdIn(at);
        const copy = (await around(at)) ?? current.find((row) => row.id === id);
        if (copy) throw refusal(copy, "belongs to");
        if (dirname(at) === at) break;
      }
      for (const row of current)
        if (await holds(rootPath, row.rootPath)) throw refusal(row, "holds");
    },

    /**
     * The copies a run of this workspace may work in. Null when dohc can't open
     * that folder to it safely, and the run starts without.
     */
    async forRun(
      workspace: { workspaceId: string; name: string },
      { eachUpTo }: RunCopiesOptions,
    ): Promise<RunCopies | null> {
      const folder = await copiesFolderOf(dependencies.copiesHome(), workspace);
      if (!fitsToolRules(folder)) return null;
      const others = [...dependencies.workspaceRoots(), dependencies.stateDir()];
      const separate = await assertSeparateDestination(folder, others).then(
        () => true,
        () => false,
      );
      if (!separate) return null;
      if (eachUpTo === undefined) return { folder, copies: [] };
      await mkdir(folder, { recursive: true });
      // What is there, since a person may have renamed a copy's folder.
      const copies = (await readdir(folder, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map(({ name }) => name);
      const fits =
        copies.length <= eachUpTo && copies.every((name) => fitsToolRules(join(folder, name)));
      return fits ? { folder, copies } : null;
    },

    create: (input: PrivateCopyCreateInput, caller: CopyCaller): Promise<PrivateCopyCreateResult> =>
      answering(async () => {
        if (await around(caller.cwd))
          throw refuse("workspace", "This folder is a private copy. Run this in the workspace.");
        if (caller.workspaceId === null || caller.workspaceId !== (await speaksFor(caller)))
          throw refuse("workspace", "Run this in the folder of the workspace to copy.");
        const workspace = await dependencies.workspace(caller.workspaceId);
        return runInKeyedLane(lanes, `create:${workspace.workspaceId}`, async () => {
          const taken = (await rows()).some(
            (row) =>
              row.workspaceId === workspace.workspaceId &&
              row.name.toLowerCase() === input.name.toLowerCase(),
          );
          if (taken)
            throw refuse(
              "name-taken",
              `This workspace already has a copy named ${input.name}. Choose another name.`,
            );
          return make(workspace, input);
        });
      }),

    list: (caller: CopyCaller): Promise<PrivateCopyListResult> =>
      answering(async () => {
        const from = await speaksFor(caller);
        const mine = (await rows()).filter((row) => from === null || row.workspaceId === from);
        const copies = await Promise.all(
          mine.map(async (row) => ({
            name: row.name,
            workspace: workspaceOf(row),
            folder: row.rootPath,
            createdAtMs: row.createdAtMs,
            state: !(await stat(row.rootPath).catch(() => null))
              ? ("missing" as const)
              : row.baseVersionId === null
                ? ("incomplete" as const)
                : ("ready" as const),
            mergeStopped: row.merging === true,
            ...lastMerge(row),
          })),
        );
        return { ok: true as const, copies };
      }),

    update: (input: PrivateCopyInput, caller: CopyCaller): Promise<PrivateCopyUpdateResult> =>
      inCopy(input, caller, (row) =>
        inFolder(row, async (copy, folder) => {
          const { updated, conflicts, notUpdated } = await update(row, copy);
          return {
            ok: true as const,
            name: row.name,
            updated,
            conflicts: listed(conflicts),
            notUpdated: listed(notUpdated),
            ...(await records(row, await dependencies.workspace(row.workspaceId), folder)),
          };
        }),
      ),

    review: (input: PrivateCopyInput, caller: CopyCaller): Promise<PrivateCopyReviewResult> =>
      inCopy(input, caller, (row) =>
        inFolder(row, async (copy) => {
          const { rootPath, steps, notMerged } = await beside(row, async (workspace) => ({
            ...(await changesIn(copy, workspace)),
            rootPath: workspace.rootPath,
          }));
          const changes = inPathOrder(steps);
          return {
            ok: true as const,
            name: row.name,
            workspace: workspaceOf(row),
            folder: row.rootPath,
            workspaceFolder: rootPath,
            changes: listed(changes),
            changesTotal: changes.length,
            conflicts: listed(pathsOf(row.conflicts)),
            notMerged: listed(notMerged),
            mergeStopped: row.merging === true,
            ...lastMerge(row),
          };
        }),
      ),

    resolve: (
      input: PrivateCopyResolveInput,
      caller: CopyCaller,
    ): Promise<PrivateCopyResolveResult> =>
      inCopy(input, caller, (row) =>
        inFolder(row, async (copy) => {
          const path = input.file.replaceAll("\\", "/");
          const conflict = row.conflicts?.find((current) => current.path === path);
          if (!conflict)
            throw refuse(
              "not-found",
              `${path} has no conflict to resolve.${row.conflicts ? " These do:" : ""}`,
              row.conflicts && pathsOf(row.conflicts),
            );
          const settled = await beside(row, (workspace) =>
            settleConflict(copy, workspace, conflict, input.keep),
          );
          if (settled === "changed")
            throw refuse(
              "changed",
              `${path} changed again since the last update. Update the copy, look at both files, then choose.`,
            );
          if (settled === "name-taken")
            throw refuse(
              "failed",
              `The copy already has something named ${path}. Move or delete it, then try again.`,
            );
          const left = row.conflicts!.filter((current) => current !== conflict);
          await keepConflicts(row, left);
          return { ok: true as const, name: row.name, path, conflicts: listed(pathsOf(left)) };
        }),
      ),

    /**
     * Asks a person, who can take their time, and answers once it merged. A run
     * has a time limit, so it hears that dohc asked and can end.
     */
    async merge(
      input: PrivateCopyInput,
      caller: CopyCaller,
      signal?: AbortSignal,
    ): Promise<PrivateCopyMergeResult> {
      const isRun = caller.runIn !== undefined;
      const question = await inCopy(input, caller, (row) =>
        inFolder(
          row,
          async (copy): Promise<{ ok: true; answer: Promise<PrivateCopyMergeResult> }> => {
            const waiting = dependencies.reviews.remind(row.id);
            if (waiting) {
              if (isRun) return { ok: true, answer: heard(row, waiting) };
              throw refuse(
                "busy",
                `dohc is already asking about ${row.name}. A person answers in ${workspaceOf(row)}, under Notices.`,
              );
            }
            const { conflicts } = await update(row, copy);
            if (conflicts.length > 0)
              throw refuse(
                "conflicts",
                `The workspace and ${row.name} both changed ${counted(conflicts.length)}. Settle each conflict, then merge again.`,
                conflicts,
              );
            return beside(row, async (workspace) => {
              const found = await changesIn(copy, workspace);
              const { steps, notMerged } = found;
              if (steps.length === 0) {
                // The merge that stopped has nothing left to finish, so its answer is over too.
                const over = row.asked?.answer?.state === "stopped";
                if (row.merging)
                  await patch(row.id, { merging: undefined, ...(over && { asked: undefined }) });
                return {
                  ok: true,
                  answer: Promise.resolve({
                    ok: true,
                    outcome: "nothing",
                    name: row.name,
                    workspace: workspaceOf(row),
                    notMerged: listed(notMerged),
                  }),
                };
              }
              const atMs = dependencies.now();
              const asked = dependencies.reviews.ask({
                copy: { id: row.id, name: row.name, rootPath: row.rootPath },
                workspace: {
                  workspaceId: row.workspaceId,
                  name: workspaceOf(row),
                  rootPath: workspace.rootPath,
                },
                steps,
                notMerged,
                askedAtMs: atMs,
                asked: () => patch(row.id, { asked: { atMs } }),
                merge: (chosen) =>
                  answering(() =>
                    alone(row.id, (now) =>
                      write(now, { steps, workspaceFolder: workspace.rootPath }, chosen),
                    ),
                  ),
                answered: (given) => patch(row.id, { asked: { atMs, answer: keptAnswer(given) } }),
              });
              return {
                ok: true,
                answer: isRun ? heard(row, { ...found, ...asked }) : asked.answer,
              };
            });
          },
        ),
      );
      if (!question.ok) return question;
      // Whoever asked may leave, such as an agent whose client gave up. The question stays.
      return signal ? abortable(question.answer, signal) : question.answer;
    },

    finish: (input: PrivateCopyFinishInput, caller: CopyCaller): Promise<PrivateCopyFinishResult> =>
      inCopy(input, caller, async (row) => {
        if (dependencies.reviews.waitingSince(row.id) !== null)
          throw refuse("busy", `dohc is asking whether to merge ${row.name}. Answer it first.`);
        const folder = { workspaceId: row.id, rootPath: row.rootPath };
        const answer = { ok: true as const, name: row.name, folder: row.rootPath };
        if (!(await stat(row.rootPath).catch(() => null))) {
          await forget(row.id);
          return { ...answer, trashed: false };
        }
        const identity = await copyFolder(folder);
        if (identity === null) {
          if (!input.discard)
            throw refuse(
              "failed",
              `${row.rootPath} isn't the folder dohc made for ${row.name}. Finish it with discard to take the copy off the list and leave the folder.`,
            );
          await forget(row.id);
          return { ...answer, trashed: false };
        }
        for (const root of dependencies.workspaceRoots())
          if (await holds(row.rootPath, root))
            throw refuse(
              "failed",
              `The workspace ${basename(root)} is inside ${row.rootPath}. Move it out first.`,
            );
        if (row.baseVersionId === null && !input.discard)
          throw refuse(
            "unmerged",
            `dohc stopped while making ${row.name}, so it can't tell whether the folder holds work. Look in ${row.rootPath}, then finish it with discard.`,
          );
        if (!input.discard) {
          const before = await filesOnDisk(row.rootPath);
          await inFolder(row, async (copy) => {
            const { steps, mine } = await workIn(copy);
            const unmerged = [
              ...new Set([
                ...steps.map(({ path }) => path),
                ...mine.apart,
                ...pathsOf(row.conflicts),
              ]),
            ].sort();
            if (unmerged.length > 0)
              throw refuse(
                "unmerged",
                `${row.name} has ${counted(unmerged.length)} the workspace doesn't have. Merge what you can and keep the rest somewhere else, or finish it with discard if the person says they can go.`,
                unmerged,
              );
          });
          // Closing the copy takes a moment, and someone may still work in it.
          if ((await filesOnDisk(row.rootPath)) !== before)
            throw refuse(
              "changed",
              `Files changed in ${row.name} while dohc was finishing it, so nothing was removed. Try again.`,
            );
        }
        try {
          await trash(folder, identity);
        } catch (error) {
          if (error instanceof Refused) throw error;
          throw refuse(
            "failed",
            `dohc couldn't move ${row.rootPath} to the trash. Close programs and terminals using it, then try again.`,
          );
        }
        await forget(row.id);
        return { ...answer, trashed: true };
      }),
  };
}

const reason = (error: unknown) => {
  const text = error instanceof Error ? error.message : String(error);
  return /[.!?]$/u.test(text) ? text : `${text}.`;
};
