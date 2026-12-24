import { lstat, readdir } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import type { RosterListing } from "@dohc/automation-executor/roster-listing";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
import { canvasFolder, inkPath, isCanvasFolder, marker } from "@dohc/workspace-contracts/canvas";
import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";
import type { WorkReferenceView } from "@dohc/workspace-contracts/links";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { grantedIndex } from "../access/accessQuery";
import type { CanvasFile, CanvasFileStay } from "../ipc/canvasFileMoveOperations";
import { absentAsNull } from "./diskSpelling";
import { moveAccessWarning } from "./moveAccessWarning";
import {
  historyPathAdmission,
  readWorkspaceEnginePolicy,
  type WorkspaceEnginePolicySnapshot,
} from "./workspaceEnginePolicyFile";
import type { MoveGuard } from "./workspaceFileMutationOwner";
import { prepareWorkspaceMove } from "./workspaceFiles";

type Workspace = { workspaceId: string; rootPath: string };
type Place = { from: string; to: string };

// A folder that holds one of these is a list or an app, and its files belong together.
const OWNS_ITS_FILES = ["collection.yaml", "dataset.json", "app.publish.json", "index.html"];

// How long the server's answer counts while the move waits for the workspace's lock.
const ANSWER_GOOD_FOR_MS = 5_000;

const folderOf = (path: string) => (path.includes("/") ? posix.dirname(path) : "");

/** Why a path isn't one a file moves from or to for a canvas share, or null. */
async function placeStays(
  root: string,
  policy: WorkspaceEnginePolicySnapshot,
  path: string,
  canvas: string,
) {
  if (policy.errors.length) return "unchecked";
  if (isSharedWithMePath(path)) return "another-persons";
  if (
    !isShareablePath(path) ||
    prepareVisibilityPolicy(policy.visibilityPolicy ?? [])(path).visibility === "hidden" ||
    !historyPathAdmission(policy)(path)
  )
    return "kept-out";
  const key = pathCollisionKey(path);
  if (OWNS_ITS_FILES.includes(basename(key))) return "part-of";
  for (let folder = folderOf(path); folder; folder = folderOf(folder)) {
    if (folder === canvas) continue;
    const names = (await readdir(join(root, folder)).catch(absentAsNull)) ?? [];
    if (names.some((name) => OWNS_ITS_FILES.includes(pathCollisionKey(name)))) return "part-of";
  }
  const folder = folderOf(key);
  return isCanvasFolder(folder) && key === pathCollisionKey(inkPath(folder))
    ? "other-sketch"
    : null;
}

/** Whether a current listing says someone else can open the canvas, the file or where it lands. */
function sharedStays(
  listing: RosterListing | null,
  canvasId: string,
  { from, to }: Place,
): CanvasFileStay | null {
  if (!listing) return "unchecked";
  let index: ReturnType<typeof grantedIndex>;
  try {
    index = grantedIndex(listing);
  } catch {
    // A share dohc can't read could be anyone's.
    return "unchecked";
  }
  // By the selectors alone, so a share of a path that holds nothing counts.
  const opens = (path: string) => index.forPath({ versionId: null, path }).length > 0;
  return opens(marker(canvasId))
    ? "canvas-shared"
    : opens(from)
      ? "shared"
      : opens(to)
        ? "shared-there"
        : null;
}

/**
 * Moves a file with a widget on a canvas into the canvas's folder before the owner shares it, and
 * back. One rule answers the Share dialog's buttons and the click, which checks this computer again
 * with the workspace's lock held: the file is still the one shown, and a listing made for this request says nobody else can
 * open the canvas, the file or the path it lands on. Anything unknown means it stays.
 */
export function createCanvasFileMoves<Event, W extends Workspace>(dependencies: {
  /** What each reference names in the open version. */
  describe(workspace: W, references: string[]): Promise<WorkReferenceView[]>;
  openVersion(workspace: W): Promise<string | null>;
  /** The shares in a listing that starts after this call, or null without one dohc can use. */
  sharesNow(workspaceId: string): Promise<RosterListing | null>;
  /** Runs work while this computer changes no share. */
  holdShares<T>(work: () => Promise<T>): Promise<T>;
  /** Whether no window holds unsaved text for the file, once each has saved it if `save` asks. */
  draftsSaved(ask: { workspaceId: string; path: string; save: boolean }): Promise<boolean>;
  movePath(
    event: Event,
    move: { workspaceId: string; fromPath: string; toPath: string },
    guard: MoveGuard<W>,
  ): Promise<{ path: string }>;
}) {
  const landing = (canvasId: string, file: CanvasFile) =>
    file.backTo ?? `${canvasFolder(canvasId)}/${basename(file.path)}`;

  /** Where the file goes, or why it stays, from this computer alone. */
  async function placeOf(
    { rootPath }: Workspace,
    policy: WorkspaceEnginePolicySnapshot,
    canvasId: string,
    file: CanvasFile,
    named: WorkReferenceView | undefined,
  ): Promise<Place | CanvasFileStay> {
    const canvas = canvasFolder(canvasId);
    const { path } = file;
    if (named?.open?.to !== "file" || named.open.path !== path) return "changed";
    // Into the canvas's folder, or out of it again.
    if (path.startsWith(`${canvas}/`) !== (file.backTo !== undefined)) return "changed";
    const why = await placeStays(rootPath, policy, path, canvas);
    if (why) return why;
    const entry = await lstat(join(rootPath, path)).catch(absentAsNull);
    if (!entry?.isFile()) return "changed";
    if (entry.size > MAX_VERSIONED_BINARY_FILE_BYTES) return "too-large";
    const spelled = landing(canvasId, file);
    if (await lstat(join(rootPath, spelled)).catch(absentAsNull)) return "name-taken";
    // As the disk spells them, which is how a share names them.
    const place = await prepareWorkspaceMove(rootPath, path, spelled);
    const [from, to] = [place.physicalFromPath, place.physicalToPath];
    if (from !== path) return "changed";
    const there = await placeStays(rootPath, policy, to, canvas);
    if (there) return there;
    return (await moveAccessWarning(rootPath, from, to)) === null ? { from, to } : "rules";
  }

  async function places(workspace: W, canvasId: string, files: readonly CanvasFile[]) {
    const version = await dependencies.openVersion(workspace);
    if (version !== "main")
      return files.map((): CanvasFileStay => (version === null ? "unchecked" : "not-main"));
    const named = await dependencies.describe(
      workspace,
      files.map((file) => file.reference),
    );
    const policy = await readWorkspaceEnginePolicy(workspace.rootPath);
    return Promise.all(
      files.map((file, n) =>
        placeOf(workspace, policy, canvasId, file, named[n]).catch(
          (): CanvasFileStay => "unchecked",
        ),
      ),
    );
  }

  const stops = new Map<string, () => void>();
  return {
    /** For each file, null when it can move now, or why it stays. */
    async check(
      workspace: W,
      { canvasId, files }: { canvasId: string; files: readonly CanvasFile[] },
    ): Promise<(CanvasFileStay | null)[]> {
      const found = await places(workspace, canvasId, files);
      if (found.every((place) => typeof place === "string")) return found;
      const listing = await dependencies.sharesNow(workspace.workspaceId).catch(() => null);
      return found.map((place) =>
        typeof place === "string" ? place : sharedStays(listing, canvasId, place),
      );
    },

    async move(
      event: Event,
      input: { workspaceId: string; canvasId: string; moveId: string; file: CanvasFile },
    ): Promise<{ path: string } | { stays: CanvasFileStay }> {
      const { workspaceId, canvasId, moveId, file } = input;
      let why: CanvasFileStay | null = null;
      let stopped = false;
      let cleared: (Place & { atMs: number }) | null = null;
      // The move carries an error only as words, so the reason stays here.
      const refuse = (reason: CanvasFileStay | null) => {
        why = stopped ? "stopped" : reason;
        if (why) throw new Error("This file stays where it is.");
      };
      const place = async (workspace: W): Promise<Place> => {
        const [found] = await places(workspace, canvasId, [file]);
        refuse(typeof found === "string" ? found : null);
        return found as Place;
      };
      const saved = async (save: boolean) =>
        refuse(
          (await dependencies.draftsSaved({ workspaceId, path: file.path, save }))
            ? null
            : "unsaved",
        );
      stops.set(moveId, () => (stopped = true));
      try {
        const { path } = await dependencies.holdShares(() =>
          dependencies.movePath(
            event,
            { workspaceId, fromPath: file.path, toPath: landing(canvasId, file) },
            {
              // The server is asked before the lock, so a slow one holds up no save in this home.
              before: async (workspace) => {
                const now = await place(workspace as W);
                await saved(true);
                const listing = await dependencies.sharesNow(workspaceId).catch(() => null);
                refuse(sharedStays(listing, canvasId, now));
                cleared = { ...now, atMs: Date.now() };
              },
              admit: async (workspace) => {
                const now = await place(workspace as W);
                // The answer is about these paths, and only while it is new.
                if (now.from !== cleared?.from || now.to !== cleared.to) refuse("changed");
                if (Date.now() - cleared!.atMs > ANSWER_GOOD_FOR_MS) refuse("unchecked");
                return saved(false);
              },
            },
          ),
        );
        return { path };
      } catch (error) {
        if (why) return { stays: why };
        throw error;
      } finally {
        stops.delete(moveId);
      }
    },

    /** The dialog that asked closed. A move already on disk stays. */
    stop(moveId: string): void {
      stops.get(moveId)?.();
    },
  };
}
