import {
  LinksEdgesInput,
  LinksEdgesResult,
  LinksInInput,
  LinksResolveInput,
  LinksInResult,
  LinksResolveResult,
} from "@dohc/workspace-contracts/links";
import { errorMessage } from "./workspaceError";
import type { ShareUnconfirmedChanges } from "./shareViewInfo";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  classifyPath,
  validateUserMaterializePath,
  validateUserReadPath,
  validateUserWritePath,
} from "@dohc/workspace-core";
import {
  SharedFileReadOnlyError,
  ShareUnavailableError,
  type PullShareViewResult,
  type ShareViewRefusal,
  type SyncRelayConnection,
} from "@dohc/workspace-contracts/relay";
import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import {
  prepareSharePath,
  sharedCollectionOf,
  visibleSharePath,
} from "@dohc/security-contract/share-selector";
import type { WorkspacePathListing } from "../ipc/bridgeContract";
import {
  assertActiveWorkspaceOperationLease,
  mediaTypeForExtension,
  type WorkspaceOperationLease,
  type WorkspaceTextReadResult,
  type WorkspaceTextWriteResult,
  WORKSPACE_ASSET_MAX_BYTES,
  workspaceTextReadResultFromBytes,
} from "./workspaceAssets";
import {
  extractListedFileIcon,
  listedIconMaxBytes,
  type ImportCopyOutcome,
  type WorkspaceFileListingEntry,
} from "./workspaceFiles";
import {
  createShareViewLifecycle,
  readSharedViewProjectionDebt,
  type CaptureSharedViewLocalDivergenceOutcome,
  type CaptureSharedViewRefreshOutcome,
  type RefreshSharedViewOutcome,
  type ShareViewPullCommitted,
  setAsideCollisionRecord,
  standaloneShareViewFailureOutcome,
  type StandaloneShareViewRefreshOutcome,
  withShareViewRefreshLifecycleLock,
} from "./sharedView";
import type { KeptShareEdit } from "./shareViewKeptEdits";
import {
  assertHeldSpellingsUnchanged,
  assertShareChangesJournalable,
  recordedShareSelector,
  SharePinInvalidError,
  type UnjournalablePath,
} from "./shareViewRecords";
import { SHARE_VIEW_REOPEN_MESSAGE, shareViewIdentityIsIntact } from "./shareViewMarker";
import {
  shareViewWriteLevel,
  shareViewWriteScopeOf,
  shareViewWriterOf,
  type ShareViewWriter,
} from "./shareWriteGate";
import { JOINED_BY_ANOTHER_ACCOUNT, MEMBERSHIP_ENDED } from "../ipc/joinedAccountWords";
import type { CredentialSessionCache } from "./credentialSessionCache";
import { isEngineTransportFailure } from "./shareViewEngineFailure";
import { resolveEngineFileTargets } from "./resolveEngineFiles";
import { createShareViewFileChanges } from "./shareViewFileChanges";
import { type ShareViewFilesOwnerCapability, withShareViewFilesOwner } from "./shareViewFilesOwner";
import type { CaptureVersionedTextStore } from "./workspaceEngineCaptureLiveStore";

export type ShareViewFilesTarget =
  | { kind: "standalone"; workspaceId: string }
  | { kind: "mount"; workspaceId: string; shareId: string };

export interface ResolvedShareViewFilesTarget {
  recipientUserId?: string;
  unsavedPaths?: string[] | null;
  unconfirmedChanges?: ShareUnconfirmedChanges;
  kind: ShareViewFilesTarget["kind"];
  /** The registry workspace that owns this received share or mount row. */
  workspaceId: string;
  /** The engine workspace that stores the received share's canonical files. */
  storeWorkspaceId: string;
  /** The root serialized by main's process-wide workspace scheduler. */
  schedulingRootPath: string;
  /** The projected folder owned by this received share. */
  rootPath: string;
  /** Null only for a damaged standalone marker whose local store stays readable. */
  shareId: string | null;
  granterEmail: string | null;
  grantedSelector: unknown;
  /** A joined workspace's stored reach, as the registry holds it. */
  reach?: unknown;
  /** The copy has no identity to send with yet, so it takes no Edit. */
  editingNotReady?: true;
  ended: boolean;
  relayUrl?: string | null;
  recipientEmail?: string | null;
  /** Present only for a mount; revalidated before any projected-folder write. */
  mountLabel?: string;
  /** Present only for a standalone view: the attachment its engine open belongs to. */
  attachmentId?: symbol;
}

export type ShareViewFileChange =
  | {
      kind: "save";
      path: string;
      text: string;
      expectedContentHash: string;
    }
  | { kind: "create"; path: string; initialText: string }
  | { kind: "move"; fromPath: string; toPath: string }
  | { kind: "delete"; path: string }
  | {
      kind: "import";
      absolutePaths: string[];
      screenAgainstRoots: string[] | null;
      targetDir: string | undefined;
    };

export type ShareViewFileChangeValue =
  | WorkspaceTextWriteResult
  | string
  | { trashed: boolean }
  | ImportCopyOutcome;

export interface ShareViewFileChangeEffect {
  path: string;
  before: "present" | "absent";
  after: "present" | "absent";
}

export type ShareViewFileChangeOutcome =
  | {
      status: "committed";
      kind: ShareViewFileChange["kind"];
      value: ShareViewFileChangeValue;
      projection: "current" | "pending";
    }
  | {
      status: "partial";
      kind: ShareViewFileChange["kind"];
      effects: ShareViewFileChangeEffect[];
      projection: "current" | "pending";
      message: string;
    }
  | {
      status: "indeterminate";
      kind: ShareViewFileChange["kind"];
      possibleEffects: ShareViewFileChangeEffect[];
      projection: "current" | "pending";
      message: string;
    };

export type ShareViewFileReadRequest =
  | { kind: "text"; path: string }
  | { kind: "asset"; path: string };

export type ShareViewFileReadOutcome =
  | ({ kind: "text" } & WorkspaceTextReadResult)
  | { kind: "asset"; bytes: Buffer; mediaType: string };

export type ShareViewProjectionStatus =
  | { state: "current" }
  | { state: "unavailable" }
  | {
      state: "pending";
      pendingPathCount: number;
      pendingPaths: string[];
      collisionPathCount: number;
      collisionPaths: string[];
      heldPathCount: number;
      heldPaths: HeldSharePath[];
      pullInFlight: boolean;
    };

// A recorded collision that waits on a person, not on repair: a local file in
// its way, or another shared spelling that owns its file on this disk.
export type HeldSharePath = UnjournalablePath & {
  reason: "local-collision" | "spelling-collision";
};

export function isHeldSharePath(entry: UnjournalablePath): entry is HeldSharePath {
  return entry.reason === "local-collision" || entry.reason === "spelling-collision";
}

export type ShareViewReconcileRequest = "settle" | "repair" | "refresh";

export type ShareViewReconcileOutcome =
  | {
      kind: "settle";
      capturedPaths: number;
      repairedPaths: number;
      unjournalablePaths: CaptureSharedViewLocalDivergenceOutcome["unjournalablePaths"];
    }
  | {
      kind: "repair";
      repairedPaths: number;
      unjournalablePaths: CaptureSharedViewLocalDivergenceOutcome["unjournalablePaths"];
      // Paths a best-effort capture gave up on. A store write may have landed first.
      failedPaths: string[];
    }
  | {
      kind: "refresh";
      outcome: StandaloneShareViewRefreshOutcome | RefreshSharedViewOutcome;
    };

export interface ShareViewFiles {
  linksEdges(target: ShareViewFilesTarget, input: LinksEdgesInput): Promise<LinksEdgesResult>;
  linksIn(target: ShareViewFilesTarget, input: LinksInInput): Promise<LinksInResult>;
  linksResolve(target: ShareViewFilesTarget, input: LinksResolveInput): Promise<LinksResolveResult>;
  end(
    lease: WorkspaceOperationLease,
    target: ShareViewFilesTarget,
    assertCurrent: () => void,
  ): Promise<void>;
  narrow(
    lease: WorkspaceOperationLease,
    target: ShareViewFilesTarget,
    assertCurrent: () => void,
    commit: (
      unsavedPaths: string[] | null,
      unconfirmedChanges: ShareUnconfirmedChanges,
    ) => Promise<void>,
  ): Promise<void>;
  mount(
    lease: WorkspaceOperationLease,
    target: PreparedShareViewFilesMount,
  ): Promise<RefreshSharedViewOutcome>;
  change(
    lease: WorkspaceOperationLease,
    target: ShareViewFilesTarget,
    change: ShareViewFileChange,
    assertCurrent?: () => void,
  ): Promise<ShareViewFileChangeOutcome>;
  read(
    target: ShareViewFilesTarget,
    request: ShareViewFileReadRequest,
  ): Promise<ShareViewFileReadOutcome>;
  lookup(target: ShareViewFilesTarget, paths: readonly string[]): Promise<WorkspacePathListing>;
  list(
    target: ShareViewFilesTarget,
    options?: {
      includeContentIdentity?: boolean;
      under?: string;
      projectedOnly?: boolean;
      // False for a caller that wants paths alone: no file is read for its
      // icon, and no entry carries one. The same files are listed either way.
      includeIcons?: boolean;
    },
  ): Promise<WorkspacePathListing>;
  projectionStatus(target: ShareViewFilesTarget): Promise<ShareViewProjectionStatus>;
  reconcile(
    lease: WorkspaceOperationLease,
    target: ShareViewFilesTarget,
    request: ShareViewReconcileRequest,
    // Internal pull scheduling state; never part of the refresh result.
    onPullCommitted?: (pulled: ShareViewPullCommitted) => void,
    // Told which unsent edits the pull replaced. A mount has none.
    onKeptEdits?: (edits: readonly KeptShareEdit[]) => void,
  ): Promise<ShareViewReconcileOutcome>;
  unmount(
    lease: WorkspaceOperationLease,
    target: Extract<ShareViewFilesTarget, { kind: "mount" }>,
  ): Promise<{ folderLeft: boolean; error?: unknown }>;
}

export type ShareViewFilesStore = CaptureVersionedTextStore;

/** The signed-in account, as main's credential cache holds it. */
export interface ShareViewAccount {
  userId: string;
  relayUrl?: string;
}

export type ShareViewSignedInAccount = ShareViewFilesDependencies["signedInAccount"];

/** The signed-in account as main's credential cache holds it, for ShareViewFiles. */
export function signedInAccountFrom(
  cache: Pick<CredentialSessionCache<ShareViewAccount>, "snapshot">,
  warm: () => Promise<unknown>,
): ShareViewSignedInAccount {
  return {
    settle: async () => {
      await warm();
    },
    current: () => cache.snapshot().credentials,
  };
}

export interface ShareViewFilesDependencies {
  /**
   * The account signed in now, or null. A received share's change asks the
   * write gate with it when it starts and again when it commits. `settle`
   * waits for the credential cache, so a load's passing null admits nothing.
   */
  signedInAccount: {
    settle(): Promise<void>;
    current(): ShareViewAccount | null;
  };
  stateFor?(target: ResolvedShareViewFilesTarget): ShareViewFilesState;
  /** Synchronous and registry-derived. It is called again after lifecycle wait. */
  resolveTarget(target: ShareViewFilesTarget): ResolvedShareViewFilesTarget | null;
  openStore(target: ResolvedShareViewFilesTarget): ShareViewFilesStore;
  resolveRelay(target: ActiveShareViewFilesTarget): Promise<SyncRelayConnection | null>;
  pull(
    target: ActiveShareViewFilesTarget,
    relay: SyncRelayConnection,
    input: {
      grantedSelector: NonNullable<ReturnType<typeof recordedShareSelector>>;
      recordRefusals: (refusals: ShareViewRefusal[]) => Promise<void>;
      recordCollisions?: (paths: readonly string[]) => Promise<void>;
      recordChangedPaths?: (paths: readonly string[]) => Promise<void>;
      shareStands?: () => Promise<boolean>;
    },
  ): Promise<PullShareViewResult>;
  recordRefusals(
    target: ActiveShareViewFilesTarget,
    refusals: readonly ShareViewRefusal[],
  ): Promise<void>;
  markEnded(
    target: ActiveShareViewFilesTarget,
    unsavedPaths?: string[] | null,
    unconfirmedChanges?: ShareUnconfirmedChanges,
  ): Promise<void>;
  updateUnsavedPaths(target: ActiveShareViewFilesTarget, paths: string[]): Promise<void>;
  retireTarget(target: ActiveShareViewFilesTarget): Promise<void>;
  assertProjectionRoot(target: ResolvedShareViewFilesTarget): Promise<void>;
  createMount(
    owner: ShareViewFilesOwnerCapability,
    target: PreparedShareViewFilesMount,
  ): Promise<void>;
  removeMount(
    owner: ShareViewFilesOwnerCapability,
    target: ActiveShareViewFilesTarget,
  ): Promise<{ folderLeft: boolean; error?: unknown }>;
}

export class ShareViewFilesState {
  readonly iconCache = new Map<string, { stamp: string; icon: string | undefined }>();
  // Each share's holds from its last refresh, repair or settle, so its status
  // can say why a recorded collision waits.
  readonly heldPaths = new Map<string, HeldSharePath[]>();
}

type ActiveShareViewFilesTarget = ResolvedShareViewFilesTarget & {
  shareId: string;
};

export type PreparedShareViewFilesMount = ActiveShareViewFilesTarget & {
  kind: "mount";
  mountLabel: string;
  relayUrl: string;
  grantedSelector: NonNullable<ReturnType<typeof recordedShareSelector>>;
};

export class ShareViewFilesTargetMissingError extends Error {
  constructor() {
    super("This received share is no longer registered in this workspace.");
    this.name = "ShareViewFilesTargetMissingError";
  }
}

export class ShareViewMountRollbackError extends Error {
  constructor(
    readonly mountError: unknown,
    readonly rollbackError: unknown,
  ) {
    super("The share mount failed and could not be fully rolled back.", {
      cause: rollbackError,
    });
    this.name = "ShareViewMountRollbackError";
  }
}

// A mount refresh that failed after its capture set the share's collision
// record aside. `failure` is what stopped it.
export class SetAsideRefreshError extends Error {
  constructor(readonly failure: unknown) {
    super(errorMessage(failure), { cause: failure });
    this.name = "SetAsideRefreshError";
  }
}

const STATUS_PATH_LIMIT = 20;
const ICON_SOURCE_MAX_BYTES = 64 * 1024;
const ICON_READ_CONCURRENCY = 8;
const ICON_CACHE_LIMIT = 4_000;

function samePath(left: string, right: string): boolean {
  return resolve(left) === resolve(right);
}

function targetKey(target: ShareViewFilesTarget): string {
  return target.kind === "standalone"
    ? `standalone:${target.workspaceId}`
    : `mount:${target.workspaceId}:${target.shareId}`;
}

function assertSameTarget(
  expected: ResolvedShareViewFilesTarget,
  current: ResolvedShareViewFilesTarget,
): void {
  if (
    expected.kind !== current.kind ||
    expected.workspaceId !== current.workspaceId ||
    expected.storeWorkspaceId !== current.storeWorkspaceId ||
    expected.shareId !== current.shareId ||
    expected.mountLabel !== current.mountLabel ||
    !samePath(expected.rootPath, current.rootPath) ||
    !samePath(expected.schedulingRootPath, current.schedulingRootPath)
  ) {
    throw new Error(
      `Received-share target changed while ${targetKey({
        kind: expected.kind,
        workspaceId: expected.workspaceId,
        ...(expected.kind === "mount" ? { shareId: expected.shareId } : {}),
      } as ShareViewFilesTarget)} was waiting. Retry the operation.`,
    );
  }
}

function assertActiveTarget(
  target: ResolvedShareViewFilesTarget,
): asserts target is ActiveShareViewFilesTarget {
  if (target.shareId === null) {
    throw new SharePinInvalidError(target.workspaceId);
  }
}

function writableSelector(target: ActiveShareViewFilesTarget, writer: ShareViewWriter | undefined) {
  const selector = recordedShareSelector(target.grantedSelector);
  if (selector === null) throw new SharePinInvalidError(target.shareId);
  if (target.kind === "standalone" && !shareViewIdentityIsIntact(target)) {
    throw new SharedFileReadOnlyError(SHARE_VIEW_REOPEN_MESSAGE);
  }
  if (writer === "other") throw new SharedFileReadOnlyError(JOINED_BY_ANOTHER_ACCOUNT);
  if (selector.wholeWorkspace === true) throw new SharedFileReadOnlyError(MEMBERSHIP_ENDED);
  if (target.kind === "mount") throw new SharedFileReadOnlyError(readOnlyWords(target));
  return selector;
}

// The levels alone: `writableSelector` checks the signed-in account.
function targetScope(target: ResolvedShareViewFilesTarget) {
  return (
    shareViewWriteScopeOf(
      {
        shareId: target.shareId,
        recipientUserId: target.recipientUserId,
        grantedSelector: target.grantedSelector,
        ended: target.ended,
        ...(target.reach === undefined ? {} : { reach: target.reach }),
        ...(target.editingNotReady ? { editingNotReady: true } : {}),
      },
      null,
    ) ?? { access: null, ended: true }
  );
}

function readOnlyWords(target: ResolvedShareViewFilesTarget): string {
  return `This shared view is read-only for you. Ask ${target.granterEmail ?? "the person who shared it"} for changes.`;
}

// The level at the path a change touches: an existing file's current path,
// or the path a new one takes. The relay decides again when it is sent.
function assertEditableAt(target: ActiveShareViewFilesTarget, path: string): void {
  const scope = targetScope(target);
  if (shareViewWriteLevel(scope, { path }) === "edit") return;
  if (shareViewWriteLevel(scope, "somewhere") !== "edit")
    throw new SharedFileReadOnlyError(readOnlyWords(target));
  const lists = recordedShareSelector(target.grantedSelector)?.collectionFolders;
  if (lists && sharedCollectionOf(lists, path) !== null)
    throw new SharedFileReadOnlyError(`Only the owner of this list can change ${path}.`);
  const granter = target.granterEmail ?? "the person who shared it";
  throw new SharedFileReadOnlyError(`${path} is read-only for you. Ask ${granter} for Edit.`);
}

function assertPathWithinGrant(
  selector: NonNullable<ReturnType<typeof recordedShareSelector>>,
  path: string,
): void {
  const prepared = prepareSharePath(path);
  if (prepared === null) {
    throw new SharedFileReadOnlyError(
      `This path is not available through the shared view: ${path}`,
    );
  }
  if (visibleSharePath(selector, prepared) === null) {
    throw new SharedFileReadOnlyError(
      `This path is outside the files shared with you: ${prepared.path}`,
    );
  }
}

function validatedReadPath(path: string): string {
  const validated = validateUserReadPath(path, { platform: process.platform });
  if (!validated.ok) {
    throw new Error(`Invalid shared file path (${validated.reason}): ${path}`);
  }
  return validated.normalized;
}

function missingFile(path: string): Error {
  return Object.assign(new Error(`Shared file not found: ${path}`), {
    code: "ENOENT",
  });
}

async function storeBytes(
  store: CaptureVersionedTextStore,
  target: ResolvedShareViewFilesTarget,
  path: string,
): Promise<Buffer> {
  const main = await store.ensureMainVersion({
    workspaceId: target.storeWorkspaceId,
  });
  const snapshot = await store.readTextFile({
    workspaceId: target.storeWorkspaceId,
    versionId: main.id,
    path,
  });
  if (snapshot === null) throw missingFile(path);
  if (snapshot.contentKind === "binary") {
    const bytes = await store.readBinaryFile({
      workspaceId: target.storeWorkspaceId,
      versionId: main.id,
      path,
    });
    if (bytes === null) throw missingFile(path);
    return Buffer.from(bytes);
  }
  return Buffer.from(snapshot.text, "utf8");
}

function foldersFor(paths: readonly string[]): string[] {
  const folders = new Set<string>();
  for (const path of paths) {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      folders.add(parts.slice(0, index).join("/"));
    }
  }
  return [...folders].sort((left, right) => left.localeCompare(right));
}

interface CanonicalFileState {
  objectId: string;
  contentKind: "text" | "binary";
  sha256: string | null;
}

type CanonicalSnapshot = Map<string, CanonicalFileState>;

async function canonicalSnapshot(
  store: ShareViewFilesStore,
  workspaceId: string,
  change: ShareViewFileChange,
): Promise<CanonicalSnapshot> {
  const main = await store.ensureMainVersion({ workspaceId });
  if (change.kind === "save" || change.kind === "create") {
    const path =
      change.kind === "save"
        ? normalizedWritePath(change.path)
        : normalizedMaterializePath(change.path);
    if (path === null) return new Map();
    const file = await store.readTextFile({
      workspaceId,
      versionId: main.id,
      path,
    });
    if (file === null) return new Map();
    return new Map([
      [
        path,
        {
          objectId: file.objectId,
          contentKind: file.contentKind === "binary" ? "binary" : "text",
          sha256: file.sha256 ?? null,
        },
      ],
    ]);
  }
  const files = await store.listTextFileMetadata({
    workspaceId,
    versionId: main.id,
  });
  return new Map(
    files.map((file) => [
      file.path,
      {
        objectId: file.objectId,
        contentKind: file.contentKind,
        sha256: file.sha256,
      },
    ]),
  );
}

function sameCanonicalState(
  left: CanonicalFileState | undefined,
  right: CanonicalFileState | undefined,
): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.objectId === right.objectId &&
      left.contentKind === right.contentKind &&
      left.sha256 === right.sha256)
  );
}

function canonicalEffects(
  before: CanonicalSnapshot,
  after: CanonicalSnapshot,
): ShareViewFileChangeEffect[] {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths]
    .filter((path) => !sameCanonicalState(before.get(path), after.get(path)))
    .sort((left, right) => left.localeCompare(right))
    .map((path) => ({
      path,
      before: before.has(path) ? "present" : "absent",
      after: after.has(path) ? "present" : "absent",
    }));
}

function normalizedMaterializePath(path: string): string | null {
  const validated = validateUserMaterializePath(path, { platform: process.platform });
  return validated.ok ? validated.normalized : null;
}

function normalizedWritePath(path: string): string | null {
  const validated = validateUserWritePath(path);
  return validated.ok ? validated.normalized : null;
}

function localDivergenceScopes(change: ShareViewFileChange): string[] {
  if (change.kind === "save" || change.kind === "delete") {
    const path = normalizedWritePath(change.path);
    return path === null ? [] : [path];
  }
  if (change.kind === "move") {
    const path = normalizedWritePath(change.fromPath);
    return path === null ? [] : [path];
  }
  return [];
}

function pathAndChildren(snapshot: CanonicalSnapshot, path: string): string[] {
  return [...snapshot.keys()].filter(
    (candidate) => candidate === path || candidate.startsWith(`${path}/`),
  );
}

function changeIsFullyApplied(
  change: ShareViewFileChange,
  before: CanonicalSnapshot,
  after: CanonicalSnapshot,
): boolean {
  switch (change.kind) {
    case "save": {
      const path = normalizedWritePath(change.path);
      const expected = createHash("sha256").update(change.text).digest("hex");
      return path !== null && after.get(path)?.sha256 === expected;
    }
    case "create": {
      const path = normalizedMaterializePath(change.path);
      const expected = createHash("sha256").update(change.initialText).digest("hex");
      return path !== null && after.get(path)?.sha256 === expected;
    }
    case "move": {
      const from = normalizedWritePath(change.fromPath);
      const to = normalizedMaterializePath(change.toPath);
      if (from === null || to === null || from === to) return false;
      const sources = pathAndChildren(before, from);
      if (sources.length === 0) return false;
      return sources.every((source) => {
        const destination = source === from ? to : `${to}/${source.slice(from.length + 1)}`;
        const original = before.get(source);
        const moved = after.get(destination);
        return (
          moved !== undefined &&
          original?.objectId === moved.objectId &&
          (source === destination || !after.has(source))
        );
      });
    }
    case "delete": {
      const path = normalizedWritePath(change.path);
      return (
        path !== null &&
        pathAndChildren(before, path).length > 0 &&
        pathAndChildren(after, path).length === 0
      );
    }
    case "import":
      // A failed import may have committed a prefix of its sources. Without an
      // engine batch result, that prefix is partial even when every readable
      // source happened to land before a later source failed.
      return false;
  }
}

function committedValueAfterFailure(
  change: Exclude<ShareViewFileChange, { kind: "import" }>,
): ShareViewFileChangeValue {
  switch (change.kind) {
    case "save":
      return {
        status: "written",
        contentHash: createHash("sha256").update(change.text).digest("hex"),
      };
    case "create":
      return normalizedMaterializePath(change.path) ?? change.path;
    case "move":
      return normalizedMaterializePath(change.toPath) ?? change.toPath;
    case "delete":
      return { trashed: false };
  }
}

export function createShareViewFiles(dependencies: ShareViewFilesDependencies): ShareViewFiles {
  const fallbackState = new ShareViewFilesState();
  const heldPathsFor = (target: ResolvedShareViewFilesTarget) =>
    (dependencies.stateFor?.(target) ?? fallbackState).heldPaths;

  function rememberIcon(
    iconCache: ShareViewFilesState["iconCache"],
    key: string,
    value: { stamp: string; icon: string | undefined },
  ): void {
    iconCache.delete(key);
    iconCache.set(key, value);
    if (iconCache.size > ICON_CACHE_LIMIT) {
      const oldest = iconCache.keys().next().value;
      if (oldest !== undefined) iconCache.delete(oldest);
    }
  }

  async function withCurrentTarget<T>(
    requested: ShareViewFilesTarget,
    run: (target: ResolvedShareViewFilesTarget) => Promise<T>,
  ): Promise<T> {
    const admitted = dependencies.resolveTarget(requested);
    if (admitted === null) throw new ShareViewFilesTargetMissingError();
    return withShareViewRefreshLifecycleLock(admitted.rootPath, async () => {
      const current = dependencies.resolveTarget(requested);
      if (current === null) throw new ShareViewFilesTargetMissingError();
      assertSameTarget(admitted, current);
      return run(current);
    });
  }

  function assertLease(
    lease: WorkspaceOperationLease,
    target?: ResolvedShareViewFilesTarget,
  ): void {
    assertActiveWorkspaceOperationLease(target?.schedulingRootPath ?? lease.rootPath, lease);
  }

  async function withStore<T>(
    target: ResolvedShareViewFilesTarget,
    run: (store: ShareViewFilesStore) => Promise<T>,
  ): Promise<T> {
    if (target.kind === "mount") {
      await dependencies.assertProjectionRoot(target);
    }
    return run(dependencies.openStore(target));
  }

  async function projectionState(
    target: ActiveShareViewFilesTarget,
  ): Promise<"current" | "pending"> {
    try {
      const debt = await readSharedViewProjectionDebt(target.rootPath, target.shareId);
      return debt.pendingPaths.size === 0 && debt.collisionPaths.size === 0 && !debt.pullInFlight
        ? "current"
        : "pending";
    } catch {
      // A canonical mutation must not be reported as failed merely because
      // its recovery record cannot be inspected. Pending is the conservative
      // statement: reconciliation will verify the projection from the store.
      return "pending";
    }
  }

  async function applyChange(
    lease: WorkspaceOperationLease,
    target: ActiveShareViewFilesTarget,
    change: ShareViewFileChange,
    selector: NonNullable<ReturnType<typeof recordedShareSelector>>,
    owner: ShareViewFilesOwnerCapability,
    // Asked again when the change commits: an await can pass while another account signs in.
    assertAdmitted: () => void,
  ): Promise<ShareViewFileChangeOutcome> {
    const lifecycle = createShareViewLifecycle(owner);
    const assertWritable = (path: string) => {
      assertPathWithinGrant(selector, path);
      assertEditableAt(target, prepareSharePath(path)?.path ?? path);
    };
    if (change.kind === "save" || change.kind === "create" || change.kind === "delete") {
      assertWritable(change.path);
    } else if (change.kind === "move") {
      assertWritable(change.fromPath);
      assertWritable(change.toPath);
    }
    const store = dependencies.openStore(target);
    const divergenceScopes = localDivergenceScopes(change);
    if (target.kind === "standalone" && divergenceScopes.length > 0) {
      const captured = await lifecycle.captureStandalone({
        rootDir: target.rootPath,
        workspaceId: target.storeWorkspaceId,
        store,
        pinnedSelector: target.grantedSelector,
        reach: target.reach,
        editingNotReady: target.editingNotReady,
        shareId: target.shareId,
        ended: target.ended,
        paths: divergenceScopes,
        preservedPaths: target.unsavedPaths,
        workspaceLease: lease,
      });
      await recordRecoveredPaths(target, captured);
      assertShareChangesJournalable(captured.unjournalablePaths);
      assertHeldSpellingsUnchanged(captured.unjournalablePaths);
    } else {
      await lifecycle.settleStoppedPull({
        rootDir: target.rootPath,
        workspaceId: target.storeWorkspaceId,
        shareId: target.shareId,
        store,
      });
    }
    const before = await canonicalSnapshot(store, target.storeWorkspaceId, change);
    const storeResolver = () => store;
    const fileChanges = createShareViewFileChanges(owner);
    try {
      let value: ShareViewFileChangeValue;
      switch (change.kind) {
        case "save":
          value = await fileChanges.writeText({
            relativePath: change.path,
            text: change.text,
            expectedContentHash: change.expectedContentHash,
            shareViewStore: storeResolver,
            assertAdmitted,
          });
          break;
        case "create":
          value = await fileChanges.createFile({
            relativePath: change.path,
            initialText: change.initialText,
            shareViewStore: storeResolver,
            assertAdmitted,
          });
          break;
        case "move":
          value = await fileChanges.movePath({
            fromPath: change.fromPath,
            toPath: change.toPath,
            shareViewStore: storeResolver,
            assertAdmitted,
          });
          break;
        case "delete":
          value = await fileChanges.deletePath({
            relativePath: change.path,
            shareViewStore: storeResolver,
            assertAdmitted,
          });
          break;
        case "import":
          value = await fileChanges.importFiles({
            absolutePaths: change.absolutePaths,
            screenAgainstRoots: change.screenAgainstRoots,
            targetDir: change.targetDir,
            shareViewStore: storeResolver,
            assertAdmitted,
            assertPathAllowed: assertWritable,
          });
          break;
      }
      return {
        status: "committed",
        kind: change.kind,
        value,
        projection: await projectionState(target),
      };
    } catch (error) {
      let after: CanonicalSnapshot;
      try {
        after = await canonicalSnapshot(store, target.storeWorkspaceId, change);
      } catch (inspectionError) {
        return {
          status: "indeterminate",
          kind: change.kind,
          possibleEffects: [],
          projection: "pending",
          message: `${errorMessage(error)} Canonical state could not be verified: ${errorMessage(inspectionError)}`,
        };
      }
      const effects = canonicalEffects(before, after);
      const projection = await projectionState(target);
      if (changeIsFullyApplied(change, before, after) && change.kind !== "import") {
        return {
          status: "committed",
          kind: change.kind,
          value: committedValueAfterFailure(change),
          projection,
        };
      }
      if (isEngineTransportFailure(error)) {
        return {
          status: "indeterminate",
          kind: change.kind,
          possibleEffects: effects,
          projection,
          message: errorMessage(error),
        };
      }
      if (effects.length === 0) throw error;
      return {
        status: "partial",
        kind: change.kind,
        effects,
        projection,
        message: errorMessage(error),
      };
    }
  }

  async function withOwnerCapability<T>(
    lease: WorkspaceOperationLease,
    target: ActiveShareViewFilesTarget,
    run: (owner: ShareViewFilesOwnerCapability) => Promise<T>,
  ): Promise<T> {
    return withShareViewFilesOwner(
      {
        resource: {
          kind: target.kind,
          workspaceId: target.workspaceId,
          storeWorkspaceId: target.storeWorkspaceId,
          schedulingRootPath: target.schedulingRootPath,
          rootPath: target.rootPath,
          shareId: target.shareId,
          ...(target.mountLabel === undefined ? {} : { mountLabel: target.mountLabel }),
          ...(target.attachmentId === undefined ? {} : { attachmentId: target.attachmentId }),
        },
        workspaceLease: lease,
      },
      run,
    );
  }

  async function reconcileWithOwner(
    lease: WorkspaceOperationLease,
    target: ActiveShareViewFilesTarget,
    request: ShareViewReconcileRequest,
    owner: ShareViewFilesOwnerCapability,
    onPullCommitted?: (pulled: ShareViewPullCommitted) => void,
    // Told which unsent edits the pull replaced. A mount has none.
    onKeptEdits?: (edits: readonly KeptShareEdit[]) => void,
  ): Promise<ShareViewReconcileOutcome> {
    const lifecycle = createShareViewLifecycle(owner);
    if (target.kind === "mount") {
      await dependencies.assertProjectionRoot(target);
    }
    const store = dependencies.openStore(target);
    const standaloneCaptureInput = () => ({
      rootDir: target.rootPath,
      workspaceId: target.storeWorkspaceId,
      store,
      pinnedSelector: target.grantedSelector,
      reach: target.reach,
      editingNotReady: target.editingNotReady,
      shareId: target.shareId,
      ended: target.ended,
      workspaceLease: lease,
      preservedPaths: target.unsavedPaths,
      bestEffort: target.unsavedPaths === null || (target.unsavedPaths?.length ?? 0) > 0,
    });
    const capture = () =>
      target.kind === "standalone"
        ? lifecycle.captureStandalone(standaloneCaptureInput())
        : (request === "refresh" ? lifecycle.captureSharedRefresh : lifecycle.captureShared)({
            rootDir: target.rootPath,
            workspaceId: target.storeWorkspaceId,
            store,
            // A mount is read-only: every edit is put back.
            journalsAt: () => false,
            shareId: target.shareId,
          });

    if (request === "settle") {
      if (target.kind !== "standalone") {
        throw new SharedFileReadOnlyError(
          "Mounted shares are read-only projections and have no local changes to settle.",
        );
      }
      const captured = await capture();
      await recordRecoveredPaths(target, captured);
      return { kind: "settle", ...captured };
    }

    let recovered: CaptureSharedViewRefreshOutcome;
    if (target.kind === "standalone" && request === "refresh") {
      const captureOutcome = await lifecycle.captureStandaloneRefresh(standaloneCaptureInput());
      if (!captureOutcome.ok) {
        return { kind: "refresh", outcome: captureOutcome };
      }
      recovered = captureOutcome.captured;
    } else {
      recovered = await capture();
    }
    await recordRecoveredPaths(target, recovered);
    const localChanges = recovered.capturedPaths + recovered.repairedPaths;

    if (request === "repair") {
      return {
        kind: "repair",
        repairedPaths: localChanges,
        unjournalablePaths: recovered.unjournalablePaths,
        failedPaths: recovered.failedPaths ?? [],
      };
    }

    const localOutcome = (
      status: RefreshSharedViewOutcome["status"],
    ): StandaloneShareViewRefreshOutcome | RefreshSharedViewOutcome => {
      const outcome: RefreshSharedViewOutcome = {
        status,
        changedPaths: localChanges,
        excludedPaths: [],
        unjournalablePaths: recovered.unjournalablePaths,
        collisionRecordQuarantined: recovered.collisionRecordQuarantined ?? false,
        refusedOps: 0,
        refusedDetail: null,
      };
      return target.kind === "standalone" ? { ok: true, ...outcome } : outcome;
    };

    try {
      let outcome: StandaloneShareViewRefreshOutcome | RefreshSharedViewOutcome;
      if (target.ended) {
        outcome = localOutcome("ended");
      } else {
        const relay = await dependencies.resolveRelay(target);
        if (relay === null) {
          outcome = localOutcome(localChanges > 0 ? "updated" : "unchanged");
        } else {
          const pull: Parameters<
            ReturnType<typeof createShareViewLifecycle>["refreshOnce"]
          >[0]["pull"] = async (input) =>
            dependencies.pull(target, relay, {
              grantedSelector: input.grantedSelector,
              recordRefusals: input.recordRefusals,
              recordCollisions: input.recordCollisions,
              recordChangedPaths: input.recordChangedPaths,
              shareStands: input.shareStands,
            });
          const recordRefusals = async (refusals: ShareViewRefusal[]) =>
            dependencies.recordRefusals(target, refusals);

          outcome =
            target.kind === "standalone"
              ? await lifecycle.reconcileStandalone({
                  rootDir: target.rootPath,
                  workspaceId: target.storeWorkspaceId,
                  relay,
                  shareId: target.shareId,
                  pull,
                  store,
                  pinnedSelector: target.grantedSelector,
                  recordRefusals,
                  captured: recovered,
                  preservedPaths: target.unsavedPaths,
                  onPullCommitted,
                  onKeptEdits,
                })
              : await lifecycle.refreshCaptured({
                  rootDir: target.rootPath,
                  workspaceId: target.storeWorkspaceId,
                  relay,
                  shareId: target.shareId,
                  pull,
                  store,
                  pinnedSelector: target.grantedSelector,
                  recordRefusals,
                  captured: recovered,
                  preservedPaths: target.unsavedPaths,
                  onPullCommitted,
                });
        }
      }
      if ("ok" in outcome ? outcome.ok && outcome.status === "ended" : outcome.status === "ended") {
        await dependencies.markEnded(target);
        await dependencies.retireTarget(target);
      }
      return { kind: "refresh", outcome };
    } catch (error) {
      // The capture set the record aside, so a refresh that then fails
      // says so too.
      if (!recovered.collisionRecordQuarantined) throw error;
      if (target.kind !== "standalone") throw new SetAsideRefreshError(error);
      return {
        kind: "refresh",
        outcome: {
          ...standaloneShareViewFailureOutcome(error, localChanges),
          ...setAsideCollisionRecord(recovered),
        },
      };
    }
  }

  async function recordRecoveredPaths(
    target: ActiveShareViewFilesTarget,
    captured: CaptureSharedViewLocalDivergenceOutcome,
  ): Promise<void> {
    const remaining = captured.remainingPreservedPaths;
    if (
      target.kind !== "standalone" ||
      target.unsavedPaths === undefined ||
      remaining === undefined
    )
      return;
    const paths = remaining;
    if (
      target.unsavedPaths !== null &&
      JSON.stringify(target.unsavedPaths) === JSON.stringify(paths)
    )
      return;
    await dependencies.updateUnsavedPaths(target, paths);
    target.unsavedPaths = paths;
  }

  async function unconfirmedChanges(
    target: ActiveShareViewFilesTarget,
  ): Promise<ShareUnconfirmedChanges> {
    const grant = recordedShareSelector(target.grantedSelector);
    if (!grant || !target.shareId) throw new SharePinInvalidError(target.shareId ?? "");
    return dependencies.openStore(target).listUnconfirmedSharePaths({
      workspaceId: target.storeWorkspaceId,
      shareId: target.shareId,
      grantedSelector: grant,
    });
  }

  async function captureUnsavedPaths(
    lease: WorkspaceOperationLease,
    target: ActiveShareViewFilesTarget,
  ): Promise<string[] | null> {
    if (target.kind !== "standalone")
      return target.unsavedPaths === null ? null : (target.unsavedPaths ?? []);
    try {
      return await withOwnerCapability(lease, target, async (owner) => {
        const captured = await createShareViewLifecycle(owner).captureStandalone({
          rootDir: target.rootPath,
          workspaceId: target.storeWorkspaceId,
          store: dependencies.openStore(target),
          pinnedSelector: target.grantedSelector,
          reach: target.reach,
          editingNotReady: target.editingNotReady,
          shareId: target.shareId,
          ended: target.ended,
          workspaceLease: lease,
          preservedPaths: target.unsavedPaths,
          bestEffort: true,
        });
        return [
          ...new Set([
            ...(captured.remainingPreservedPaths ?? target.unsavedPaths ?? []),
            ...(captured.failedPaths ?? []),
            // A held spelling's file is another spelling's, not unsaved work.
            ...captured.unjournalablePaths
              .filter((entry) => entry.reason !== "spelling-collision")
              .map((entry) => entry.path),
          ]),
        ];
      });
    } catch {
      // Capture cannot veto a relay-confirmed restriction. Keep all disk files
      // when a store or recovery-record failure prevented path enumeration.
      return null;
    }
  }

  // `waits`: the journal keeps the unsent changes and sends them when Edit
  // returns, as a membership's do when its level drops. Only what the journal
  // could not take is then at risk.
  async function captureBeforeRestriction(
    lease: WorkspaceOperationLease,
    target: ActiveShareViewFilesTarget,
    waits = false,
  ) {
    const unsavedPaths = await captureUnsavedPaths(lease, target);
    let snapshot: ShareUnconfirmedChanges = { paths: [], unchecked: false, checked: 0 };
    if (target.kind === "standalone" && !waits) {
      try {
        snapshot = await unconfirmedChanges(target);
      } catch {
        snapshot = { paths: [], unchecked: true, checked: 0 };
      }
    }
    return {
      unsavedPaths,
      unconfirmedChanges: {
        paths: [
          ...new Set([
            ...snapshot.paths,
            ...(unsavedPaths ?? []),
            ...(snapshot.unchecked ? (target.unconfirmedChanges?.paths ?? []) : []),
          ]),
        ],
        unchecked: snapshot.unchecked || unsavedPaths === null,
        checked: snapshot.checked,
      },
    };
  }

  return {
    async end(lease, requested, assertCurrent) {
      assertLease(lease);
      return withCurrentTarget(requested, async (target) => {
        assertLease(lease, target);
        assertActiveTarget(target);
        assertCurrent();
        const captured = await captureBeforeRestriction(lease, target);
        assertCurrent();
        await dependencies.markEnded(target, captured.unsavedPaths, captured.unconfirmedChanges);
        await dependencies.retireTarget(target);
      });
    },
    async narrow(lease, requested, assertCurrent, commit) {
      assertLease(lease);
      return withCurrentTarget(requested, async (target) => {
        assertLease(lease, target);
        assertActiveTarget(target);
        assertCurrent();
        const captured = await captureBeforeRestriction(
          lease,
          target,
          recordedShareSelector(target.grantedSelector)?.wholeWorkspace === true,
        );
        assertCurrent();
        await commit(captured.unsavedPaths, captured.unconfirmedChanges);
      });
    },
    async mount(lease, prepared) {
      assertLease(lease, prepared);
      const requested: Extract<ShareViewFilesTarget, { kind: "mount" }> = {
        kind: "mount",
        workspaceId: prepared.workspaceId,
        shareId: prepared.shareId,
      };
      if (dependencies.resolveTarget(requested) !== null) {
        throw new Error("This share is already added to this workspace.");
      }
      return withShareViewRefreshLifecycleLock(prepared.rootPath, async () => {
        assertLease(lease, prepared);
        if (dependencies.resolveTarget(requested) !== null) {
          throw new Error("This share is already added to this workspace.");
        }
        return withOwnerCapability(lease, prepared, async (owner) => {
          let mounted = false;
          try {
            await dependencies.createMount(owner, prepared);
            mounted = true;
            const registered = dependencies.resolveTarget(requested);
            if (registered === null) {
              throw new Error("The share mount was not registered.");
            }
            assertSameTarget(prepared, registered);
            assertActiveTarget(registered);
            const reconciled = await reconcileWithOwner(lease, registered, "refresh", owner);
            if (reconciled.kind !== "refresh" || "ok" in reconciled.outcome) {
              throw new Error("Share mount refresh returned an invalid result.");
            }
            if (reconciled.outcome.status === "ended") {
              throw new ShareUnavailableError();
            }
            return reconciled.outcome;
          } catch (error) {
            if (!mounted) throw error;
            try {
              const rollback = await dependencies.removeMount(owner, prepared);
              if (rollback.folderLeft) {
                throw new ShareViewMountRollbackError(error, rollback.error);
              }
            } catch (rollbackError) {
              if (rollbackError instanceof ShareViewMountRollbackError) {
                throw rollbackError;
              }
              throw new ShareViewMountRollbackError(error, rollbackError);
            }
            throw error;
          }
        });
      });
    },

    async change(lease, requested, change, assertCurrent) {
      assertLease(lease);
      return withCurrentTarget(requested, async (target) => {
        assertLease(lease, target);
        assertActiveTarget(target);
        // A share's level belongs to the account that received it, so the
        // gate hears who is signed in. Signed out, a change stays here until
        // that account is back.
        const live = target.kind === "standalone" && !target.ended;
        if (live) await dependencies.signedInAccount.settle();
        const admitted = () =>
          writableSelector(
            target,
            live ? shareViewWriterOf(target, dependencies.signedInAccount.current()) : undefined,
          );
        assertCurrent?.();
        const selector = admitted();
        return withOwnerCapability(lease, target, (owner) =>
          applyChange(lease, target, change, selector, owner, () => {
            assertCurrent?.();
            admitted();
          }),
        );
      });
    },

    async linksEdges(requested, input) {
      return withCurrentTarget(requested, (target) =>
        withStore(target, async (store) => {
          const page = await store.linkEdges(LinksEdgesInput.parse(input));
          const tracked = (path: string) => classifyEngineFilePath(path).kind === "tracked";
          return {
            ...page,
            files: page.files.filter((row) => tracked(row.path)),
            entries: page.entries.filter((row) => tracked(row.source) && tracked(row.target)),
            unchecked: page.unchecked.filter(tracked),
          };
        }),
      );
    },
    async linksIn(requested, input) {
      return withCurrentTarget(requested, (target) =>
        withStore(target, async (store) => {
          const page = await store.incomingLinks(LinksInInput.parse(input));
          const tracked = (path: string) => classifyEngineFilePath(path).kind === "tracked";
          return page && tracked(page.subject.path)
            ? {
                ...page,
                entries: page.entries.filter((row) => tracked(row.source)),
                unchecked: page.unchecked.filter(tracked),
              }
            : null;
        }),
      );
    },
    async linksResolve(requested, input) {
      return withCurrentTarget(requested, (target) =>
        withStore(target, async (store) => {
          const parsed = LinksResolveInput.parse(input);
          if (classifyEngineFilePath(validatedReadPath(parsed.source)).kind !== "tracked")
            throw new SharedFileReadOnlyError(
              "This path is not available through the shared view.",
            );
          const result = await store.resolveLinks(parsed);
          return {
            ...result,
            results: result.results.map((row) =>
              row && classifyEngineFilePath(row.path ?? row.create).kind === "tracked" ? row : null,
            ),
          };
        }),
      );
    },
    async read(requested, request) {
      return withCurrentTarget(requested, async (target) => {
        const path = validatedReadPath(request.path);
        if (classifyEngineFilePath(path).kind !== "tracked") {
          throw new SharedFileReadOnlyError(
            `This path is not available through the shared view: ${request.path}`,
          );
        }
        const bytes = await withStore(target, (store) => storeBytes(store, target, path));
        if (request.kind === "asset") {
          if (bytes.byteLength > WORKSPACE_ASSET_MAX_BYTES) {
            throw new Error(
              `Asset too large to serve (${bytes.byteLength} bytes): ${request.path}`,
            );
          }
          return {
            kind: "asset",
            bytes,
            mediaType: mediaTypeForExtension(path),
          };
        }
        return {
          kind: "text",
          ...workspaceTextReadResultFromBytes(bytes),
        };
      });
    },

    async lookup(requested, paths) {
      return withCurrentTarget(requested, (target) =>
        withStore(target, async (store) => {
          const main = await store.ensureMainVersion({ workspaceId: target.storeWorkspaceId });
          const files: WorkspaceFileListingEntry[] = [];
          const resolved = await resolveEngineFileTargets(
            store,
            target.storeWorkspaceId,
            paths.map((path) => ({ path })),
            undefined,
            main.id,
          );
          resolved.forEach((file, index) => {
            if (
              file.status === "found" &&
              file.path === paths[index] &&
              classifyEngineFilePath(file.path).kind === "tracked"
            ) {
              files.push({ path: file.path, kind: classifyPath(file.path).kind });
            }
          });
          return { files, folders: [] };
        }),
      );
    },

    async list(requested, options) {
      return withCurrentTarget(requested, async (target) => {
        const iconCache = dependencies.stateFor?.(target).iconCache ?? fallbackState.iconCache;
        return withStore(target, async (store) => {
          const main = await store.ensureMainVersion({
            workspaceId: target.storeWorkspaceId,
          });
          const metadata = await store.listTextFileMetadata({
            workspaceId: target.storeWorkspaceId,
            versionId: main.id,
            ...(options?.under === undefined ? {} : { under: options.under }),
          });
          const debt =
            options?.projectedOnly && target.shareId
              ? await readSharedViewProjectionDebt(target.rootPath, target.shareId)
              : null;
          if (options?.projectedOnly && (!debt || debt.pullInFlight))
            throw new Error("Refresh this share and try again.");
          const visible = metadata.filter(
            ({ path }) =>
              classifyEngineFilePath(path).kind === "tracked" &&
              !debt?.collisionPaths.has(path) &&
              !debt?.pendingPaths.has(path),
          );
          const includeIcons = options?.includeIcons !== false;
          const iconSources = visible.filter((entry) => {
            if (!includeIcons || entry.contentKind !== "text") return false;
            const maxBytes = listedIconMaxBytes(entry.path, ICON_SOURCE_MAX_BYTES);
            return maxBytes !== null && (entry.byteLength ?? Number.POSITIVE_INFINITY) <= maxBytes;
          });
          const uncached = iconSources.filter((entry) => {
            const key = `${target.storeWorkspaceId}\0${entry.path}`;
            const stamp = entry.sha256 ?? entry.latestMomentId;
            return iconCache.get(key)?.stamp !== stamp;
          });
          let nextIcon = 0;
          await Promise.all(
            Array.from(
              {
                length: Math.min(ICON_READ_CONCURRENCY, uncached.length),
              },
              async () => {
                for (;;) {
                  const entry = uncached[nextIcon++];
                  if (!entry) return;
                  const key = `${target.storeWorkspaceId}\0${entry.path}`;
                  const stamp = entry.sha256 ?? entry.latestMomentId;
                  let icon: string | undefined;
                  try {
                    const snapshot = await store.readTextFile({
                      workspaceId: target.storeWorkspaceId,
                      versionId: main.id,
                      path: entry.path,
                    });
                    if (snapshot && snapshot.contentKind !== "binary") {
                      icon = extractListedFileIcon(entry.path, snapshot.text);
                    }
                  } catch {
                    // Listing stays available if one optional icon cannot be read.
                  }
                  rememberIcon(iconCache, key, { stamp, icon });
                }
              },
            ),
          );
          const files: WorkspaceFileListingEntry[] = [];
          for (const entry of visible) {
            const file: WorkspaceFileListingEntry = {
              path: entry.path,
              kind: classifyPath(entry.path).kind,
            };
            if (options?.includeContentIdentity === true) {
              file.contentIdentity = [entry.objectId, entry.sha256, entry.latestMomentId].join(":");
            }
            if (includeIcons && listedIconMaxBytes(entry.path, ICON_SOURCE_MAX_BYTES) !== null) {
              const cached = iconCache.get(`${target.storeWorkspaceId}\0${entry.path}`);
              const stamp = entry.sha256 ?? entry.latestMomentId;
              if (cached?.stamp === stamp && cached.icon) {
                file.icon = cached.icon;
              }
            }
            files.push(file);
          }
          files.sort((left, right) => left.path.localeCompare(right.path));
          return { files, folders: foldersFor(files.map((file) => file.path)) };
        });
      });
    },

    async projectionStatus(requested) {
      return withCurrentTarget(requested, async (target) => {
        if (target.shareId === null) return { state: "unavailable" };
        if (target.kind === "mount") {
          await dependencies.assertProjectionRoot(target);
        }
        let debt: Awaited<ReturnType<typeof readSharedViewProjectionDebt>>;
        try {
          debt = await readSharedViewProjectionDebt(target.rootPath, target.shareId);
        } catch {
          return {
            state: "pending",
            pendingPathCount: 0,
            pendingPaths: [],
            collisionPathCount: 0,
            collisionPaths: [],
            heldPathCount: 0,
            heldPaths: [],
            pullInFlight: false,
          };
        }
        if (debt.pendingPaths.size === 0 && debt.collisionPaths.size === 0 && !debt.pullInFlight) {
          return { state: "current" };
        }
        const pendingPaths = [...debt.pendingPaths].sort();
        const collisionPaths = [...debt.collisionPaths].sort();
        // A hold counts only while its collision is still recorded.
        const heldPaths = (heldPathsFor(target).get(target.shareId) ?? [])
          .filter((entry) => debt.collisionPaths.has(entry.path))
          .sort((left, right) => left.path.localeCompare(right.path));
        return {
          state: "pending",
          pendingPathCount: pendingPaths.length,
          pendingPaths: pendingPaths.slice(0, STATUS_PATH_LIMIT),
          collisionPathCount: collisionPaths.length,
          collisionPaths: collisionPaths.slice(0, STATUS_PATH_LIMIT),
          heldPathCount: heldPaths.length,
          heldPaths: heldPaths.slice(0, STATUS_PATH_LIMIT),
          pullInFlight: debt.pullInFlight,
        };
      });
    },

    async reconcile(lease, requested, request, onPullCommitted, onKeptEdits) {
      assertLease(lease);
      return withCurrentTarget(requested, async (target) => {
        assertLease(lease, target);
        assertActiveTarget(target);
        const outcome = await withOwnerCapability(lease, target, (owner) =>
          reconcileWithOwner(lease, target, request, owner, onPullCommitted, onKeptEdits),
        );
        const settled = outcome.kind === "refresh" ? outcome.outcome : outcome;
        if ("unjournalablePaths" in settled) {
          heldPathsFor(target).set(
            target.shareId,
            settled.unjournalablePaths.filter(isHeldSharePath),
          );
        }
        return outcome;
      });
    },

    async unmount(lease, requested) {
      assertLease(lease);
      return withCurrentTarget(requested, async (target) => {
        assertLease(lease, target);
        assertActiveTarget(target);
        if (target.kind !== "mount") {
          throw new Error("Only a mounted share can be removed from a workspace.");
        }
        return withOwnerCapability(lease, target, (owner) =>
          dependencies.removeMount(owner, target),
        );
      });
    },
  };
}
