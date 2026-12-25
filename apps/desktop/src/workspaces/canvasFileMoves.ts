import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import type { RosterListing } from "@dohc/automation-executor/roster-listing";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { policyHidesFile } from "@dohc/security-contract/effective-policy";
import {
  canvasFolder,
  inkPath,
  isCanvasFolder,
  Layout,
  marker,
  workReferences,
} from "@dohc/workspace-contracts/canvas";
import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";
import type { WorkReferenceView } from "@dohc/workspace-contracts/links";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import {
  BUILD_OUTPUT_DIRS,
  discoverSites,
  SITE_DISCOVERY_FILE_NAMES,
  type WorkspaceSiteSource,
} from "@dohc/workspace-core/sites";
import { grantedIndex } from "../access/accessQuery";
import type { CanvasFile, CanvasFileStay, CanvasPerson } from "../ipc/canvasFileMoveOperations";
import { absentAsNull } from "./diskSpelling";
import { moveAccessWarning } from "./moveAccessWarning";
import { appIsBuiltFrom } from "./ownerAppPublication";
import { ShareChangePending } from "./shareChangeGate";
import { sourceForFile } from "./sitePackage";
import {
  historyPathAdmission,
  policyAdmitsNewPath,
  readWorkspaceEnginePolicy,
  type WorkspaceEnginePolicySnapshot,
} from "./workspaceEnginePolicyFile";
import type { MoveGuard } from "./workspaceFileMutationOwner";
import { prepareWorkspaceMove } from "./workspaceFiles";
import { assertResolvedWorkspacePath } from "./workspaceRealPath";

type Workspace = { workspaceId: string; rootPath: string };
type Place = { from: string; to: string };

// A folder that holds one of these is a list, and its files belong together.
const LIST_DEFINITIONS = ["collection.yaml", "dataset.json"];
const DEFINES_ITS_FOLDER = [...LIST_DEFINITIONS, "app.publish.json", "index.html"];

// How long the server's answer counts, from when it was asked.
const ANSWER_GOOD_FOR_MS = 5_000;

const folderOf = (path: string) => (path.includes("/") ? posix.dirname(path) : "");
const within = (path: string, folder: string) =>
  pathCollisionKey(path).startsWith(`${pathCollisionKey(folder)}/`);

async function namesIn(root: string, folder: string) {
  const names = (await readdir(join(root, folder)).catch(absentAsNull)) ?? [];
  return new Set(names.map(pathCollisionKey));
}

/** Whether a list or app owns the file: one whose folder holds it, or an app at the home's top. */
async function isPartOf(root: string, path: string, canvas: string): Promise<boolean> {
  if (DEFINES_ITS_FOLDER.includes(basename(pathCollisionKey(path)))) return true;
  // What the site catalog reads to find an app in any folder above the file.
  const signals: (string | WorkspaceSiteSource)[] = [];
  for (let folder: string | null = folderOf(path); folder !== null;) {
    if (folder !== canvas) {
      const names = await namesIn(root, folder);
      if (folder && LIST_DEFINITIONS.some((name) => names.has(name))) return true;
      for (const name of SITE_DISCOVERY_FILE_NAMES)
        if (names.has(pathCollisionKey(name)))
          signals.push(await sourceForFile(root, posix.join(folder, name)));
      for (const output of BUILD_OUTPUT_DIRS)
        if (
          names.has(output) &&
          (await namesIn(root, posix.join(folder, output))).has("index.html")
        )
          signals.push(posix.join(folder, output, "index.html"));
    }
    folder = folder ? folderOf(folder) : null;
  }
  const sites = discoverSites(signals);
  if (sites.some((site) => site.root)) return true;
  // An app at the top would claim the whole home, so only what it's built from stays with it.
  if (!sites.length || isCanvasFolder(path.split("/", 1)[0])) return false;
  if (SITE_DISCOVERY_FILE_NAMES.includes(path)) return true;
  const manifest = await readFile(join(root, "app.publish.json")).catch(absentAsNull);
  return appIsBuiltFrom(".", manifest, path);
}

/** Why a path isn't one a file moves from or to for a canvas share, or null. */
async function placeStays(
  root: string,
  policy: WorkspaceEnginePolicySnapshot,
  path: string,
  canvas: string,
): Promise<CanvasFileStay | null> {
  if (policy.errors.length) return "unchecked";
  if (isSharedWithMePath(path)) return "another-persons";
  if (
    !isShareablePath(path) ||
    !historyPathAdmission(policy)(path) ||
    !policyAdmitsNewPath(policy, path) ||
    policyHidesFile({ ...policy, path, ignoresCase: policy.ignoresCase === true })
  )
    return "kept-out";
  if (await isPartOf(root, path, canvas)) return "part-of";
  const key = pathCollisionKey(path);
  const folder = folderOf(key);
  return isCanvasFolder(folder) && key === pathCollisionKey(inkPath(folder))
    ? "other-sketch"
    : null;
}

/** Why a file stays, or null, and the people who can open it in the canvas's folder. */
type Said = { why: CanvasFileStay | null; people: CanvasPerson[] };
const staysFor = (why: CanvasFileStay): Said => ({ why, people: [] });

/** What one listing says about moving a file. */
function serverSays(
  listing: RosterListing | null,
  canvasId: string,
): (file: CanvasFile, place: Place) => Said {
  if (!listing || listing.grants === null) return () => staysFor("unchecked");
  const folders = listing.canvasListFolders;
  let index: ReturnType<typeof grantedIndex>;
  try {
    index = grantedIndex(listing);
  } catch {
    // A share dohc can't read could be anyone's.
    return () => staysFor("unchecked");
  }
  // By the selectors alone, so a share of a path that holds nothing counts.
  const sharesOf = (path: string) => index.forPath({ versionId: null, path });
  const ofCanvas = sharesOf(marker(canvasId));
  const canvasGrants = new Set(ofCanvas.map((share) => share.grantId));
  // A link or a Group opens the canvas for people the dialog can't name.
  const unnamed = ofCanvas.some((share) => share.via === "link")
    ? "canvas-linked"
    : ofCanvas.some((share) => share.selector?.kind)
      ? "canvas-group"
      : null;
  return ({ backTo }, { from, to }) => {
    if (unnamed) return staysFor(unnamed);
    // Outside the canvas nobody may open the file, and in it only those who have the canvas.
    const back = backTo !== undefined;
    const inside = sharesOf(back ? from : to);
    const others = inside.some((share) => !canvasGrants.has(share.grantId));
    const opensOutside = sharesOf(back ? to : from).length > 0;
    if (back ? others : opensOutside) return staysFor("shared");
    if (back ? opensOutside : others) return staysFor("shared-there");
    // The server leaves a folder that ever held a list out of a canvas share, files and all.
    if (!back && !folders) return staysFor("unchecked");
    if (!back && folders!.some((folder) => within(to, folder))) return staysFor("was-list");
    const people = new Map<string, CanvasPerson>();
    for (const { recipientUserId: account, recipientEmail: email } of inside) {
      const id = account === null ? `invited:${email}` : `account:${account}`;
      people.set(id, { id, name: email ?? account ?? "Unnamed person" });
    }
    return { why: null, people: [...people.values()].sort((a, b) => (a.name < b.name ? -1 : 1)) };
  };
}

/**
 * Moves a file with a widget on a canvas into the canvas's folder, and back. One rule answers the
 * Share dialog's buttons and the click: the canvas still shows this file, and a listing made for
 * this request says nobody can open the file or the path it lands on but the people the dialog
 * named, who have the canvas. The click checks this computer again with the workspace's lock held, right
 * before the file moves. Anything unknown means it stays.
 */
export function createCanvasFileMoves<Event, W extends Workspace>(dependencies: {
  /** What each reference names in the open version. */
  describe(workspace: W, references: string[]): Promise<WorkReferenceView[]>;
  openVersion(workspace: W): Promise<string | null>;
  /** The shares in a listing that starts after this call, or null without one dohc can use. */
  sharesNow(workspaceId: string): Promise<RosterListing | null>;
  /** Runs work while this computer gives nobody a share in the home, or throws ShareChangePending. */
  holdShares<T>(workspaceId: string, work: () => Promise<T>): Promise<T>;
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
    // A path the window sent, so it's checked as text, then as the disk resolves it, before a look.
    const spelled = landing(canvasId, file);
    if (!isShareablePath(spelled)) return "kept-out";
    const target = await assertResolvedWorkspacePath({
      rootPath,
      absolutePath: join(rootPath, spelled),
      spelled,
      label: "Move destination",
      access: "entry",
    });
    // A folder deleted since isn't made again.
    const parent = await lstat(dirname(target.resolvedAbsolute)).catch(() => null);
    if (!parent?.isDirectory()) return "changed";
    if (await lstat(target.resolvedAbsolute).catch(absentAsNull)) return "name-taken";
    // As the disk spells them, which is how a share names them.
    const place = await prepareWorkspaceMove(rootPath, path, spelled);
    const [from, to] = [place.physicalFromPath, place.physicalToPath];
    if (from !== path) return "changed";
    const there = await placeStays(rootPath, policy, to, canvas);
    if (there) return there;
    if (file.backTo === undefined) {
      const names = await namesIn(rootPath, canvas);
      if (LIST_DEFINITIONS.some((name) => names.has(name))) return "was-list";
    }
    return (await moveAccessWarning(rootPath, from, to)) === null ? { from, to } : "rules";
  }

  /**
   * The references of the widgets on the canvas now, none once it was deleted. It reads the file
   * itself: the move holds the lock that the canvas reader waits for.
   */
  async function placedOn({ rootPath }: Workspace, canvasId: string) {
    const text = await readFile(join(rootPath, marker(canvasId)), "utf8").catch(absentAsNull);
    const layout = text === null ? null : Layout.parse(JSON.parse(text));
    return new Set(layout && !layout.deleted ? workReferences(layout.cards) : []);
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
    const placed = await placedOn(workspace, canvasId).catch(() => null);
    if (!placed) return files.map((): CanvasFileStay => "unchecked");
    return Promise.all(
      files.map(async (file, n): Promise<Place | CanvasFileStay> => {
        if (!placed.has(file.reference)) return "changed";
        return placeOf(workspace, policy, canvasId, file, named[n]).catch(() => "unchecked");
      }),
    );
  }

  /** What the server says now. An answer that took too long says nothing. */
  async function askServer(workspaceId: string, canvasId: string) {
    const askedAtMs = performance.now();
    const fresh = () => performance.now() - askedAtMs <= ANSWER_GOOD_FOR_MS;
    const listing = await dependencies.sharesNow(workspaceId).catch(() => null);
    return { says: serverSays(fresh() ? listing : null, canvasId), fresh };
  }

  const stops = new Map<string, () => void>();
  return {
    /** For each file, null when it can move now, or why it stays, and who has the canvas. */
    async check(
      workspace: W,
      { canvasId, files }: { canvasId: string; files: readonly CanvasFile[] },
    ): Promise<{ stays: (CanvasFileStay | null)[]; people: CanvasPerson[][] }> {
      const found = await places(workspace, canvasId, files);
      const asks = found.some((place) => typeof place !== "string");
      const server = asks ? await askServer(workspace.workspaceId, canvasId) : null;
      const said = found.map((place, n) =>
        typeof place === "string" ? staysFor(place) : server!.says(files[n]!, place),
      );
      return { stays: said.map(({ why }) => why), people: said.map(({ people }) => people) };
    },

    async move(
      event: Event,
      input: {
        workspaceId: string;
        canvasId: string;
        moveId: string;
        file: CanvasFile;
        people: readonly string[];
      },
    ): Promise<{ path: string } | { stays: CanvasFileStay }> {
      const { workspaceId, canvasId, moveId, file } = input;
      let why: CanvasFileStay | null = null;
      let stopped = false;
      let cleared: (Place & { fresh: () => boolean }) | null = null;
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
        const { path } = await dependencies.holdShares(workspaceId, () =>
          dependencies.movePath(
            event,
            { workspaceId, fromPath: file.path, toPath: landing(canvasId, file) },
            {
              // The server is asked before the lock, so a slow one holds up no save in this home.
              before: async (workspace) => {
                const now = await place(workspace as W);
                await saved(true);
                const { says, fresh } = await askServer(workspaceId, canvasId);
                const { why: stays, people } = says(file, now);
                const named = new Set(input.people);
                const same =
                  people.length === named.size && people.every(({ id }) => named.has(id));
                refuse(stays ?? (same ? null : "people-changed"));
                cleared = { ...now, fresh };
              },
              admit: async (workspace) => {
                await saved(false);
                const now = await place(workspace as W);
                // The answer is about these paths, and only while it is new. Its age comes last.
                if (now.from !== cleared?.from || now.to !== cleared.to) refuse("changed");
                refuse(cleared!.fresh() ? null : "unchecked");
              },
            },
          ),
        );
        return { path };
      } catch (error) {
        if (why) return { stays: why };
        if (error instanceof ShareChangePending) return { stays: "unchecked" };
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
