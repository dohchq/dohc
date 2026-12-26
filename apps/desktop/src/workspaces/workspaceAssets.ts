import { workspacePathKey } from "./workspacePathKey";
import {
  sameFsEntry,
  type FsEntryIdentity,
  validateUserMaterializePath,
  validateUserReadPath,
  validateUserWritePath,
} from "@dohc/workspace-core";
import { documentWords } from "@dohc/interface-words/documents";
import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TextDecoder } from "node:util";
import { renameWithRetry } from "../atomicReplaceFile";
import { isInside } from "../security/pathContainment";
import {
  BoundedFileReadChangedError,
  BoundedFileReadNotFileError,
  BoundedFileReadTooLargeError,
  BoundedFileReadUnverifiableError,
  readFileHandleExact,
  readFileHandleTruncated,
} from "./boundedFileRead";
import { existingAncestor } from "./workspaceFiles";
import { assertResolvedWorkspacePath } from "./workspaceRealPath";
import { WORKSPACE_TEXT_EDITOR_MAX_BYTES } from "./workspaceTextLimits";

// Media types served to the renderer for binary assets. Kept small and
// explicit — only types a view actually renders (image/audio src, pdf);
// anything unknown is served as octet-stream (download, never executed).
const MEDIA_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  avif: "image/avif",
  bmp: "image/bmp",
  pdf: "application/pdf",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
};

export function mediaTypeForExtension(path: string): string {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return MEDIA_TYPES[ext] ?? "application/octet-stream";
}

const IMAGE_ASSET_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg", "avif", "bmp"]);

/** Validate the image-attachment contract and return its canonical path. */
export function normalizeWorkspaceImageAssetPath(relativePath: string): string {
  const validated = validateUserMaterializePath(relativePath, { platform: process.platform });
  if (!validated.ok) {
    throw new Error(`Invalid image attachment path (${validated.reason}): ${relativePath}`);
  }
  const extension = validated.normalized
    .slice(validated.normalized.lastIndexOf(".") + 1)
    .toLowerCase();
  if (!IMAGE_ASSET_EXTENSIONS.has(extension)) {
    throw new Error("The attachment path must end with a supported image extension.");
  }
  return validated.normalized;
}

// Resolves a workspace-relative path to a real absolute path inside the
// workspace, enforcing path-safety and real-path containment — a renderer
// can never resolve a path that escapes the root or follows a symlink out.
// `access` picks the lexical validator: "write" (the default — fail closed)
// refuses the reserved shared-with-me projection; "read" allows it (share
// mounts exist to be read) while keeping every other guard identical.
async function resolveWorkspaceFileTarget(
  rootPath: string,
  relativePath: string,
  access: "read" | "write" = "write",
): Promise<{
  realTarget: string;
  normalized: string;
  resolvedPath: string;
}> {
  const validated =
    access === "read"
      ? validateUserReadPath(relativePath, { platform: process.platform })
      : validateUserWritePath(relativePath);
  if (!validated.ok) {
    throw new Error(`Invalid asset path (${validated.reason}): ${relativePath}`);
  }
  // This resolver follows the path (it hands back a path every caller then
  // opens), so an in-workspace alias reads or writes whatever it points at.
  // The reservation is therefore decided on where the path lands, and the
  // caller receives that resolution — resolving the spelling a second time
  // would hand back a target no rule was applied to.
  const { relative: resolvedPath, resolvedAbsolute } = await assertResolvedWorkspacePath({
    rootPath,
    absolutePath: join(rootPath, validated.normalized),
    spelled: relativePath,
    label: "Asset path",
    access,
  });
  return {
    realTarget: resolvedAbsolute,
    normalized: validated.normalized,
    resolvedPath: resolvedPath.replaceAll("\\", "/"),
  };
}

/** Resolve a not-yet-created disk target to the path whose identity it uses. */
export interface WorkspaceMaterializePath {
  requestedPath: string;
  resolvedPath: string;
}

export async function resolveWorkspaceMaterializePath(
  rootPath: string,
  relativePath: string,
): Promise<WorkspaceMaterializePath & { resolvedAbsolute: string }> {
  const validated = validateUserMaterializePath(relativePath, { platform: process.platform });
  if (!validated.ok) {
    throw new Error(`Invalid materialize path (${validated.reason}): ${relativePath}`);
  }
  const { relative: resolvedPath, resolvedAbsolute } = await assertResolvedWorkspacePath({
    rootPath,
    absolutePath: join(rootPath, validated.normalized),
    spelled: relativePath,
    label: "Materialize path",
    access: "write",
  });
  return {
    requestedPath: validated.normalized,
    resolvedPath: resolvedPath.replaceAll("\\", "/"),
    resolvedAbsolute,
  };
}

export async function resolveWorkspaceFile(
  rootPath: string,
  relativePath: string,
  access: "read" | "write" = "write",
): Promise<{
  realTarget: string;
  normalized: string;
  resolvedPath: string;
}> {
  const target = await resolveWorkspaceFileTarget(rootPath, relativePath, access);
  // Public callers need a file that is already there: the OS opener is handed
  // one, the editor's save renames onto one, and the database paths open one.
  // A prepared owner read delays this proof until after owner classification,
  // because canonical share bytes may exist while their projection does not.
  await stat(target.realTarget);
  return target;
}

// A save moves the old file into .dohc, then moves the new one from beside it
// into its place. For a moment nothing is there, or the path seems to lead
// elsewhere. The longest such moment measured on a busy PC was 82 ms.
const SAVE_WAIT_MS = 500;

async function isSavingBeside(
  rootPath: string,
  relativePath: string,
  access: "read" | "write",
): Promise<boolean> {
  try {
    // The path may have been refused, so list only a folder it may lead to.
    const { resolvedAbsolute } = await assertResolvedWorkspacePath({
      ...{ rootPath, absolutePath: dirname(join(rootPath, relativePath)) },
      ...{ spelled: relativePath, label: "Document path", access },
    });
    const names = await readdir(resolvedAbsolute);
    return names.some((name) => name.startsWith(".dohc-write-") && name.endsWith(".tmp"));
  } catch {
    return false;
  }
}

/** Null when no document is there. Waits for a save that is replacing its file. */
export async function resolveWorkspaceDocument(
  rootPath: string,
  relativePath: string,
  access: "read" | "write",
): Promise<string | null> {
  const until = performance.now() + SAVE_WAIT_MS;
  for (let last = false; ;) {
    try {
      return (await resolveWorkspaceFile(rootPath, relativePath, access)).resolvedPath;
    } catch (error) {
      if (last) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") return null;
        throw error;
      }
      // A save can end between two looks, so there is always one more.
      last = performance.now() > until || !(await isSavingBeside(rootPath, relativePath, access));
      if (!last) await delay(10);
    }
  }
}

// Media views buffer the whole file into the privileged main process before
// serving — cap it so one oversized file can't OOM/freeze the app (same
// reasoning as MAX_TEXT_BYTES, sized for real images/audio).
export const WORKSPACE_ASSET_MAX_BYTES = 64 * 1024 * 1024;

export interface WorkspaceAssetSource {
  /** The authoritative workspace-relative path after following aliases. */
  path: string;
  bytes: Buffer;
  mediaType: string;
}

const FILE_CHANGED_DURING_READ = "This file changed while dohc was reading it. Try again.";
const FILE_IDENTITY_UNVERIFIABLE = "dohc could not confirm this is the same file. Try again.";

function assertSameFile(expected: FsEntryIdentity, actual: FsEntryIdentity): void {
  const comparison = sameFsEntry(expected, actual);
  if (comparison === "replaced") {
    throw new Error(FILE_CHANGED_DURING_READ);
  }
  if (comparison === "unknown") {
    throw new Error(FILE_IDENTITY_UNVERIFIABLE);
  }
}

function throwWorkspaceBoundedReadError(error: unknown): never {
  if (error instanceof BoundedFileReadChangedError) {
    throw new Error(FILE_CHANGED_DURING_READ);
  }
  if (error instanceof BoundedFileReadUnverifiableError) {
    throw new Error(FILE_IDENTITY_UNVERIFIABLE);
  }
  if (error instanceof BoundedFileReadNotFileError) {
    throw new Error("This path is not a file. Choose a file and try again.");
  }
  throw error;
}

/** A read bound to the file identity captured after owner classification. */
export interface PreparedWorkspaceFileRead {
  readonly path: string;
  readAsset(): Promise<WorkspaceAssetSource>;
  readText(): Promise<WorkspaceTextReadResult>;
  withVerifiedPath<T>(run: (absolutePath: string) => Promise<T>): Promise<T>;
  withVerifiedPathSync<T>(
    run: (absolutePath: string) => T extends PromiseLike<unknown> ? never : T,
  ): Promise<T>;
}

export interface ResolvedWorkspaceFileRead {
  /** Canonical path for owner classification; no local file is opened yet. */
  readonly path: string;
  prepare(): Promise<PreparedWorkspaceFileRead>;
}

class PreparedWorkspaceFileReadCapability implements PreparedWorkspaceFileRead {
  readonly #rootPath: string;
  readonly #realTarget: string;
  readonly #resolvedPath: string;
  readonly #spelledPath: string;
  readonly #requestedPath: string;
  readonly #identity: FsEntryIdentity;

  constructor(input: {
    rootPath: string;
    realTarget: string;
    resolvedPath: string;
    spelledPath: string;
    requestedPath: string;
    identity: FsEntryIdentity;
  }) {
    this.#rootPath = input.rootPath;
    this.#realTarget = input.realTarget;
    this.#resolvedPath = input.resolvedPath;
    this.#spelledPath = input.spelledPath;
    this.#requestedPath = input.requestedPath;
    this.#identity = input.identity;
  }

  get path(): string {
    return this.#resolvedPath;
  }

  async #openVerified(): Promise<FileHandle> {
    let handle: FileHandle;
    try {
      handle = await open(this.#realTarget, "r");
    } catch {
      throw new Error(FILE_IDENTITY_UNVERIFIABLE);
    }
    try {
      let info;
      try {
        info = await handle.stat({ bigint: true });
      } catch {
        throw new Error(FILE_IDENTITY_UNVERIFIABLE);
      }
      assertSameFile(this.#identity, info);
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async #withVerifiedHandle<T>(run: (handle: FileHandle) => T | Promise<T>): Promise<T> {
    const handle = await this.#openVerified();
    try {
      return await run(handle);
    } finally {
      await handle.close();
    }
  }

  readAsset(): Promise<WorkspaceAssetSource> {
    return this.#withVerifiedHandle(async (handle) => {
      let bytes: Buffer;
      try {
        bytes = (await readFileHandleExact(handle, WORKSPACE_ASSET_MAX_BYTES)).bytes;
      } catch (error) {
        if (error instanceof BoundedFileReadTooLargeError) {
          throw new Error(`Asset too large to serve (${error.size} bytes): ${this.#spelledPath}`);
        }
        throwWorkspaceBoundedReadError(error);
      }
      return {
        path: this.#resolvedPath,
        bytes,
        mediaType: mediaTypeForExtension(this.#requestedPath),
      };
    });
  }

  readText(): Promise<WorkspaceTextReadResult> {
    return withOrderedWorkspaceTargetPath(this.#rootPath, this.#realTarget, () =>
      this.#withVerifiedHandle(readTextHandle),
    );
  }

  withVerifiedPathSync<T>(
    run: (absolutePath: string) => T extends PromiseLike<unknown> ? never : T,
  ): Promise<T> {
    return this.#withVerifiedHandle(async () => {
      await this.#assertCanonicalPath();
      try {
        const result = run(this.#realTarget);
        if (
          (typeof result === "object" || typeof result === "function") &&
          result !== null &&
          "then" in result &&
          typeof result.then === "function"
        ) {
          throw new Error("Verified file path operations must finish synchronously.");
        }
        return result;
      } finally {
        await this.#assertCanonicalPath();
      }
    });
  }

  withVerifiedPath<T>(run: (absolutePath: string) => Promise<T>): Promise<T> {
    return this.#withVerifiedHandle(async () => {
      await this.#assertCanonicalPath();
      try {
        return await run(this.#realTarget);
      } finally {
        await this.#assertCanonicalPath();
      }
    });
  }

  async #assertCanonicalPath(): Promise<void> {
    let currentCanonical: string;
    let pathInfo;
    try {
      currentCanonical = await realpath(this.#realTarget);
      pathInfo = await stat(this.#realTarget, { bigint: true });
    } catch {
      throw new Error(FILE_IDENTITY_UNVERIFIABLE);
    }
    if (workspacePathKey(currentCanonical) !== workspacePathKey(this.#realTarget)) {
      throw new Error(FILE_CHANGED_DURING_READ);
    }
    assertSameFile(this.#identity, pathInfo);
  }
}

class ResolvedWorkspaceFileReadCapability implements ResolvedWorkspaceFileRead {
  readonly #rootPath: string;
  readonly #realTarget: string;
  readonly #resolvedPath: string;
  readonly #requestedPath: string;
  readonly #spelledPath: string;

  constructor(
    rootPath: string,
    realTarget: string,
    resolvedPath: string,
    requestedPath: string,
    spelledPath: string,
  ) {
    this.#rootPath = rootPath;
    this.#realTarget = realTarget;
    this.#resolvedPath = resolvedPath;
    this.#requestedPath = requestedPath;
    this.#spelledPath = spelledPath;
  }

  get path(): string {
    return this.#resolvedPath;
  }

  async prepare(): Promise<PreparedWorkspaceFileRead> {
    let handle: FileHandle;
    try {
      handle = await open(this.#realTarget, "r");
    } catch {
      throw new Error(FILE_IDENTITY_UNVERIFIABLE);
    }
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile()) {
        throw new Error(
          `This path is not a file: ${this.#spelledPath}. Choose a file and try again.`,
        );
      }
      let current: Awaited<ReturnType<typeof assertResolvedWorkspacePath>>;
      try {
        current = await assertResolvedWorkspacePath({
          rootPath: this.#rootPath,
          absolutePath: this.#realTarget,
          spelled: this.#spelledPath,
          label: "File path",
          access: "read",
        });
      } catch {
        throw new Error(FILE_IDENTITY_UNVERIFIABLE);
      }
      if (current.relative.replaceAll("\\", "/") !== this.#resolvedPath) {
        throw new Error(FILE_CHANGED_DURING_READ);
      }
      const identity: FsEntryIdentity = info;
      let pathInfo;
      try {
        pathInfo = await stat(current.resolvedAbsolute, { bigint: true });
      } catch {
        throw new Error(FILE_IDENTITY_UNVERIFIABLE);
      }
      assertSameFile(identity, pathInfo);
      return new PreparedWorkspaceFileReadCapability({
        rootPath: this.#rootPath,
        realTarget: this.#realTarget,
        resolvedPath: this.#resolvedPath,
        requestedPath: this.#requestedPath,
        spelledPath: this.#spelledPath,
        identity,
      });
    } finally {
      await handle.close();
    }
  }
}

export async function resolveWorkspaceFileRead(
  rootPath: string,
  relativePath: string,
): Promise<ResolvedWorkspaceFileRead> {
  const { realTarget, normalized, resolvedPath } = await resolveWorkspaceFileTarget(
    rootPath,
    relativePath,
    "read",
  );
  return new ResolvedWorkspaceFileReadCapability(
    rootPath,
    realTarget,
    resolvedPath,
    normalized,
    relativePath,
  );
}

export function prepareWorkspaceFileRead(
  rootPath: string,
  relativePath: string,
): Promise<PreparedWorkspaceFileRead> {
  return resolveWorkspaceFileRead(rootPath, relativePath).then((source) => source.prepare());
}

// Text views (markdown/CSV/JSON/plain) read content over IPC rather than via a
// renderer fetch — a file:// renderer can't fetch a custom scheme. Capped so a
// huge file can't stream megabytes through IPC; oversize falls back to a
// download affordance in the renderer.
const MAX_TEXT_BYTES = WORKSPACE_TEXT_EDITOR_MAX_BYTES;

export type WorkspaceTextReadResult =
  // Text decoded from bytes that aren't UTF-8 has lost characters, so no save may write it.
  | { text: string; truncated: false; contentHash: string; notUtf8?: true }
  | { text: string; truncated: true; contentHash: null };

export type WorkspaceTextWriteResult =
  | { status: "written"; contentHash: string }
  | { status: "conflict"; currentContentHash: string | null };

function hashContent(content: Uint8Array | string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function workspaceTextReadResultFromBytes(
  bytes: Buffer,
  totalByteLength = bytes.byteLength,
): WorkspaceTextReadResult {
  const truncated = totalByteLength > MAX_TEXT_BYTES;
  const content = bytes.subarray(0, Math.min(bytes.byteLength, MAX_TEXT_BYTES));
  if (truncated) {
    return {
      text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(content, {
        stream: true,
      }),
      truncated: true,
      contentHash: null,
    };
  }
  return {
    text: content.toString("utf8"),
    truncated: false,
    contentHash: hashContent(content),
    ...(isUtf8(content) ? {} : { notUtf8: true as const }),
  };
}

function isMissingTargetError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

class WorkspaceTextTargetMissingError extends Error {}

class WorkspaceTextRetryConflictError extends Error {
  constructor(readonly currentContentHash: string | null) {
    super("Text changed before rename retry");
  }
}

function siblingTempPath(target: string, now: number, uniqueId: string): string {
  return join(dirname(target), `.dohc-write-${process.pid}-${now}-${uniqueId}.tmp`);
}

export function createAtomicTextWriter(deps: {
  now: () => number;
  uniqueId: () => string;
  writeFile: (temp: string, text: string) => Promise<void>;
  rename: (temp: string, target: string) => Promise<void>;
  wait?: (milliseconds: number) => Promise<void>;
  platform?: NodeJS.Platform;
  remove: (temp: string) => Promise<void>;
  readCurrentContentHash: (target: string) => Promise<string | null>;
}) {
  return async (
    target: string,
    text: string,
    expectedContentHash: string,
  ): Promise<WorkspaceTextWriteResult> => {
    const temp = siblingTempPath(target, deps.now(), deps.uniqueId());
    let committed = false;
    try {
      await deps.writeFile(temp, text);
      // Optimistic preimage check, not a filesystem compare-and-swap. An
      // uncooperative process can still change the target between this read
      // and the rename, and the rename destroys that change. A conflict means
      // we observed a mismatch before the atomic replacement; written means
      // that replacement landed. The Rust materializer instead moves the
      // target aside and checks what it moved.
      const currentContentHash = await deps.readCurrentContentHash(target);
      if (currentContentHash !== expectedContentHash) {
        return { status: "conflict", currentContentHash };
      }
      try {
        await renameWithRetry(temp, target, deps, async () => {
          const currentContentHash = await deps.readCurrentContentHash(target);
          if (currentContentHash !== expectedContentHash) {
            throw new WorkspaceTextRetryConflictError(currentContentHash);
          }
        });
      } catch (error) {
        if (error instanceof WorkspaceTextRetryConflictError) {
          return { status: "conflict", currentContentHash: error.currentContentHash };
        }
        throw error;
      }
      committed = true;
      return { status: "written", contentHash: hashContent(text) };
    } finally {
      if (!committed) await deps.remove(temp).catch(() => undefined);
    }
  };
}

async function enqueueOrdered<T>(
  tails: Map<string, Promise<void>>,
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(run);
  const tail = current.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, tail);
  try {
    return await current;
  } finally {
    if (tails.get(key) === tail) tails.delete(key);
  }
}

type WorkspaceOperationEntry = {
  mode: "shared" | "exclusive";
  run: () => Promise<{ changed: boolean }>;
};

type WorkspaceOperationState = {
  activeShared: number;
  activeExclusive: boolean;
  generation: number;
  queue: WorkspaceOperationEntry[];
};

declare const workspaceOperationLeaseBrand: unique symbol;

/**
 * Proof that an operation holds the process-wide scheduler for one workspace
 * root. Received-share mutations require this proof so they cannot bypass the
 * same admission boundary used by ordinary workspace writes.
 */
export interface WorkspaceOperationLease {
  readonly rootPath: string;
  readonly [workspaceOperationLeaseBrand]: true;
}

class WorkspaceOperationSupersededError extends Error {
  constructor() {
    super("A file or folder changed before this write started. Try the action again.");
    this.name = "WorkspaceOperationSupersededError";
  }
}

export function createWorkspaceOperationScheduler() {
  const states = new Map<string, WorkspaceOperationState>();
  const activeLeases = new WeakMap<WorkspaceOperationLease, string>();
  const resolvedPathKey = (value: string) =>
    process.platform === "win32" ? resolve(value).toLowerCase() : value;

  const drain = (key: string, state: WorkspaceOperationState): void => {
    if (state.activeExclusive) return;
    if (state.queue.length === 0) {
      if (state.activeShared === 0) states.delete(key);
      return;
    }

    const releaseShared = () => {
      state.activeShared -= 1;
      drain(key, state);
    };
    const releaseExclusive = () => {
      state.activeExclusive = false;
      drain(key, state);
    };
    if (state.queue[0]?.mode === "exclusive") {
      if (state.activeShared > 0) return;
      const entry = state.queue.shift();
      if (!entry) return;
      state.activeExclusive = true;
      void entry.run().then((outcome) => {
        if (outcome.changed) state.generation += 1;
        releaseExclusive();
      }, releaseExclusive);
      return;
    }

    // Admit the contiguous shared prefix together. Once an exclusive request
    // reaches the head, later shared requests wait behind it instead of
    // starving the workspace mutation.
    while (state.queue[0]?.mode === "shared") {
      const entry = state.queue.shift();
      if (!entry) break;
      state.activeShared += 1;
      void entry.run().then(releaseShared, releaseShared);
    }
  };

  const enqueue = <T>(
    rootPath: string,
    mode: "shared" | "exclusive",
    operation: (markChanged: () => void, lease: WorkspaceOperationLease) => Promise<T>,
    staleSensitive = false,
    markOnSuccess = true,
  ): Promise<T> => {
    const key = resolvedPathKey(rootPath);
    const state = states.get(key) ?? {
      activeShared: 0,
      activeExclusive: false,
      generation: 0,
      queue: [],
    };
    states.set(key, state);
    const admittedGeneration = state.generation;
    const result = new Promise<T>((resolve, reject) => {
      state.queue.push({
        mode,
        run: async () => {
          if (staleSensitive && state.generation !== admittedGeneration) {
            reject(new WorkspaceOperationSupersededError());
            return { changed: false };
          }
          let changed = false;
          const lease = Object.freeze({ rootPath }) as WorkspaceOperationLease;
          activeLeases.set(lease, key);
          try {
            const value = await operation(() => {
              changed = true;
            }, lease);
            if (mode === "exclusive" && markOnSuccess) changed = true;
            resolve(value);
          } catch (error) {
            reject(error);
          } finally {
            activeLeases.delete(lease);
          }
          return { changed };
        },
      });
    });
    drain(key, state);
    return result;
  };

  return {
    shared: <T>(rootPath: string, operation: () => Promise<T>) =>
      enqueue(rootPath, "shared", () => operation()),
    staleSensitiveShared: <T>(
      rootPath: string,
      operation: (lease: WorkspaceOperationLease) => Promise<T>,
    ) => enqueue(rootPath, "shared", (_markChanged, lease) => operation(lease), true),
    exclusive: <T>(
      rootPath: string,
      operation: (markChanged: () => void, lease: WorkspaceOperationLease) => Promise<T>,
      options?: { markOnSuccess?: boolean },
    ) => enqueue(rootPath, "exclusive", operation, false, options?.markOnSuccess),
    assertActiveLease: (rootPath: string, lease: WorkspaceOperationLease): void => {
      if (activeLeases.get(lease) !== resolvedPathKey(rootPath)) {
        throw new Error("Workspace operation lease is inactive or belongs to another root.");
      }
    },
  };
}

export type WorkspaceOperationScheduler = ReturnType<typeof createWorkspaceOperationScheduler>;

export function createOrderedWorkspaceTextAccess(deps: {
  resolveTarget: (
    rootPath: string,
    relativePath: string,
    access: "read" | "write",
  ) => Promise<string>;
  readTarget: (target: string) => Promise<WorkspaceTextReadResult>;
  writeTarget: (
    target: string,
    text: string,
    expectedContentHash: string,
  ) => Promise<WorkspaceTextWriteResult>;
  scheduler?: WorkspaceOperationScheduler;
}) {
  const rootTails = new Map<string, Promise<void>>();
  const targetTails = new Map<string, Promise<void>>();
  const scheduler = deps.scheduler ?? createWorkspaceOperationScheduler();

  const admit = async <T>(
    rootPath: string,
    relativePath: string,
    access: "read" | "write",
    run: (target: string) => Promise<T>,
  ): Promise<T> => {
    // Different relative spellings can resolve to one file. Queue before
    // resolution at workspace scope, then admit the resolved operation in
    // that order. The target queue owns the operation so other files proceed.
    let admittedOperation!: Promise<T>;
    await enqueueOrdered(rootTails, workspacePathKey(rootPath), async () => {
      const target = await deps.resolveTarget(rootPath, relativePath, access);
      admittedOperation = enqueueOrdered(targetTails, workspacePathKey(target), () => run(target));
    });
    return admittedOperation;
  };

  return {
    read: (rootPath: string, relativePath: string) =>
      scheduler.shared(rootPath, () => admit(rootPath, relativePath, "read", deps.readTarget)),
    write: (rootPath: string, relativePath: string, text: string, expectedContentHash: string) =>
      scheduler.shared(rootPath, () =>
        admit(rootPath, relativePath, "write", (target) =>
          deps.writeTarget(target, text, expectedContentHash),
        ),
      ),
    // The caller already holds scheduler admission for this root. Re-entering
    // it can deadlock behind a later exclusive request, so retain only the
    // existing root/target ordering here.
    writeInLease: (
      rootPath: string,
      lease: WorkspaceOperationLease,
      relativePath: string,
      text: string,
      expectedContentHash: string,
    ): Promise<WorkspaceTextWriteResult> => {
      try {
        scheduler.assertActiveLease(rootPath, lease);
      } catch (error) {
        return Promise.reject(error);
      }
      return admit(rootPath, relativePath, "write", (target) => {
        scheduler.assertActiveLease(rootPath, lease);
        return deps.writeTarget(target, text, expectedContentHash);
      });
    },
    // The callback must not read, write, or take another lock on this target.
    // Re-entering targetTails would deadlock on the lock it holds.
    orderedOnResolvedTarget: <T>(
      rootPath: string,
      resolvedTarget: string,
      run: () => Promise<T>,
    ): Promise<T> =>
      scheduler.shared(rootPath, () =>
        enqueueOrdered(targetTails, workspacePathKey(resolvedTarget), run),
      ),
    // The caller already owns scheduler admission for this exact root. Taking
    // another shared admission can deadlock behind a queued exclusive request.
    orderedOnResolvedTargetInLease: <T>(
      rootPath: string,
      lease: WorkspaceOperationLease,
      resolvedTarget: string,
      run: () => Promise<T>,
    ): Promise<T> => {
      try {
        scheduler.assertActiveLease(rootPath, lease);
      } catch (error) {
        return Promise.reject(error);
      }
      return enqueueOrdered(targetTails, workspacePathKey(resolvedTarget), () => {
        scheduler.assertActiveLease(rootPath, lease);
        return run();
      });
    },
  };
}

async function readTextHandle(handle: FileHandle): Promise<WorkspaceTextReadResult> {
  try {
    const result = await readFileHandleTruncated(handle, MAX_TEXT_BYTES);
    return workspaceTextReadResultFromBytes(result.bytes, result.totalByteLength);
  } catch (error) {
    throwWorkspaceBoundedReadError(error);
  }
}

async function readTextTarget(target: string): Promise<WorkspaceTextReadResult> {
  const handle = await open(target, "r");
  try {
    return await readTextHandle(handle);
  } finally {
    await handle.close();
  }
}

// The hash a text read of `target` answers, or null when it is gone or too long to read whole.
export async function readCurrentContentHash(target: string): Promise<string | null> {
  try {
    return (await readTextTarget(target)).contentHash;
  } catch (error) {
    if (isMissingTargetError(error)) return null;
    throw error;
  }
}

/**
 * Refuses a text save over the bytes `expectedContentHash` names when they
 * aren't UTF-8. Any other bytes pass, for the save's own hash check to answer.
 */
export async function refuseSaveOverNonUtf8(
  target: string,
  expectedContentHash: string,
): Promise<void> {
  const current = await readTextTarget(target).catch((error: unknown) => {
    if (isMissingTargetError(error)) return null;
    throw error;
  });
  if (
    current &&
    !current.truncated &&
    current.notUtf8 &&
    current.contentHash === expectedContentHash
  )
    throw new Error(documentWords.notUtf8);
}

const atomicTextWriter = createAtomicTextWriter({
  now: Date.now,
  uniqueId: randomUUID,
  writeFile: async (temp, text) => writeFile(temp, text, "utf8"),
  rename,
  remove: async (temp) => rm(temp, { force: true }),
  readCurrentContentHash,
});

const workspaceOperationScheduler = createWorkspaceOperationScheduler();

export function assertActiveWorkspaceOperationLease(
  rootPath: string,
  lease: WorkspaceOperationLease,
): void {
  workspaceOperationScheduler.assertActiveLease(rootPath, lease);
}

const orderedWorkspaceTextAccess = createOrderedWorkspaceTextAccess({
  resolveTarget: async (rootPath, relativePath, access) => {
    // Resolution runs in the root's queue, so every read of a workspace waits
    // on it. A read opens the target next anyway and fails there the same way
    // if it is missing, so it skips the separate existence stat a write needs.
    if (access === "read") {
      return (await resolveWorkspaceFileTarget(rootPath, relativePath, "read")).realTarget;
    }
    try {
      return (await resolveWorkspaceFile(rootPath, relativePath, access)).realTarget;
    } catch (error) {
      if (access === "write" && isMissingTargetError(error)) {
        throw new WorkspaceTextTargetMissingError();
      }
      throw error;
    }
  },
  readTarget: readTextTarget,
  writeTarget: async (target, text, expectedContentHash) => {
    await refuseSaveOverNonUtf8(target, expectedContentHash);
    return atomicTextWriter(target, text, expectedContentHash);
  },
  scheduler: workspaceOperationScheduler,
});

export function withOrderedWorkspaceTargetPath<T>(
  rootPath: string,
  resolvedTarget: string,
  run: () => Promise<T>,
): Promise<T> {
  return orderedWorkspaceTextAccess.orderedOnResolvedTarget(rootPath, resolvedTarget, run);
}

export function withOrderedWorkspaceTargetPathInLease<T>(
  rootPath: string,
  lease: WorkspaceOperationLease,
  resolvedTarget: string,
  run: () => Promise<T>,
): Promise<T> {
  return orderedWorkspaceTextAccess.orderedOnResolvedTargetInLease(
    rootPath,
    lease,
    resolvedTarget,
    run,
  );
}

/** Writes text to a file whose turn the caller holds. Taking the turn again would wait for itself. */
export async function writeWorkspaceTextInTurn(
  resolvedTarget: string,
  text: string,
  expectedContentHash: string,
): Promise<WorkspaceTextWriteResult> {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
    throw new Error(`Text exceeds the ${MAX_TEXT_BYTES}-byte editor limit`);
  }
  return atomicTextWriter(resolvedTarget, text, expectedContentHash);
}

export function withSharedWorkspaceOperation<T>(
  rootPath: string,
  operation: () => Promise<T>,
): Promise<T> {
  return workspaceOperationScheduler.shared(rootPath, operation);
}

export function withExclusiveWorkspaceOperation<T>(
  rootPath: string,
  operation: (markChanged: () => void, lease: WorkspaceOperationLease) => Promise<T>,
  options?: { markOnSuccess?: boolean },
): Promise<T> {
  return workspaceOperationScheduler.exclusive(rootPath, operation, options);
}

export function withStaleSensitiveWorkspaceOperation<T>(
  rootPath: string,
  operation: (lease: WorkspaceOperationLease) => Promise<T>,
): Promise<T> {
  return workspaceOperationScheduler.staleSensitiveShared(rootPath, operation);
}

// The editor's save path: same validation + real-path containment as reads,
// atomic temp+rename so the watcher (and any reader) never sees a torn file,
// and the same byte bound as reads — the editor can never write a file it
// couldn't have loaded.
export async function writeWorkspaceText(
  rootPath: string,
  relativePath: string,
  text: string,
  expectedContentHash: string,
): Promise<WorkspaceTextWriteResult> {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
    throw new Error(`Text exceeds the ${MAX_TEXT_BYTES}-byte editor limit`);
  }
  try {
    return await orderedWorkspaceTextAccess.write(
      rootPath,
      relativePath,
      text,
      expectedContentHash,
    );
  } catch (error) {
    if (error instanceof WorkspaceTextTargetMissingError) {
      return { status: "conflict", currentContentHash: null };
    }
    throw error;
  }
}

export async function writeWorkspaceTextInLease(
  rootPath: string,
  lease: WorkspaceOperationLease,
  relativePath: string,
  text: string,
  expectedContentHash: string,
): Promise<WorkspaceTextWriteResult> {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
    throw new Error(`Text exceeds the ${MAX_TEXT_BYTES}-byte editor limit`);
  }
  try {
    return await orderedWorkspaceTextAccess.writeInLease(
      rootPath,
      lease,
      relativePath,
      text,
      expectedContentHash,
    );
  } catch (error) {
    if (error instanceof WorkspaceTextTargetMissingError) {
      return { status: "conflict", currentContentHash: null };
    }
    throw error;
  }
}

// Writes image bytes pasted or dropped into the editor next to the current
// document. A renderer can never write outside the workspace or follow a
// symlink out, and a 20MB cap keeps a giant paste from wedging the main
// process.
const MAX_ASSET_WRITE_BYTES = 20 * 1024 * 1024;

// The security-critical write core: validate → realpath-contain (via the
// nearest existing ancestor, since the target/parent may not exist yet) →
// mkdir → re-contain the now-real parent (defeats a symlink swapped in during
// mkdir) → publish with an atomic hard link that refuses every existing leaf,
// including a dangling link, instead of following or replacing it.
export async function writeContainedFile(
  rootPath: string,
  relativePath: string,
  data: Uint8Array,
  kind: "asset" | "database",
): Promise<string> {
  const validated = validateUserMaterializePath(relativePath, { platform: process.platform });
  if (!validated.ok) {
    throw new Error(`Invalid ${kind} path (${validated.reason}): ${relativePath}`);
  }
  // Assets may reuse identical content, so judge their leaf. Database imports
  // never follow the leaf. An existing link counts as an occupied name.
  const { resolvedAbsolute: absolute } = await assertResolvedWorkspacePath({
    rootPath,
    absolutePath: join(rootPath, validated.normalized),
    spelled: relativePath,
    label: kind === "database" ? "Database path" : "Asset path",
    access: kind === "database" ? "entry" : "write",
  });
  const realRoot = await realpath(rootPath);
  // Everything below works on the resolution the guard judged: the mkdir, the
  // staging file, and the commit. Rebuilding the path from the spelling would
  // let an ancestor alias swapped after the check redirect all three.
  const parent = dirname(absolute);
  const escaped =
    kind === "database"
      ? `Invalid database path (escapes workspace): ${relativePath}`
      : `Asset path escapes workspace: ${relativePath}`;
  if (!isInside(realRoot, await existingAncestor(parent))) {
    throw new Error(escaped);
  }
  await mkdir(parent, { recursive: true });
  if (!isInside(realRoot, await realpath(parent))) {
    throw new Error(escaped);
  }
  const temp = siblingTempPath(absolute, Date.now(), randomUUID());
  const handle = await open(temp, "wx");
  try {
    await handle.writeFile(data);
    await handle.close();
    // Publish a fully written inode atomically without replacing a target.
    await link(temp, absolute).catch((error: NodeJS.ErrnoException) => {
      if (kind === "database" && error.code === "EEXIST") {
        throw new Error(`Database already exists: ${validated.normalized}`);
      }
      throw error;
    });
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  await rm(temp, { force: true }).catch((error) => {
    if (kind === "database") throw error;
  });
  return validated.normalized;
}

export async function writeWorkspaceAsset(
  rootPath: string,
  relativePath: string,
  bytes: Uint8Array,
): Promise<void> {
  await workspaceOperationScheduler.staleSensitiveShared(rootPath, async (lease) => {
    const path = await resolveWorkspaceMaterializePath(rootPath, relativePath);
    await writeWorkspaceAssetInLease(rootPath, lease, path, bytes);
  });
}

export async function writeWorkspaceAssetInLease(
  rootPath: string,
  lease: WorkspaceOperationLease,
  target: WorkspaceMaterializePath,
  bytes: Uint8Array,
): Promise<void> {
  workspaceOperationScheduler.assertActiveLease(rootPath, lease);
  const requestedPath = normalizeWorkspaceImageAssetPath(target.requestedPath);
  const resolvedPath = normalizeWorkspaceImageAssetPath(target.resolvedPath);
  if (bytes.byteLength > MAX_ASSET_WRITE_BYTES) {
    throw new Error(`Asset exceeds the ${MAX_ASSET_WRITE_BYTES}-byte write limit`);
  }
  try {
    await writeContainedFile(rootPath, resolvedPath, bytes, "asset");
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }

  const changedCollision = () =>
    new Error(
      `An image attachment changed at ${requestedPath} before this write could finish. Try the action again.`,
    );
  const existingLeaf = await lstat(join(rootPath, requestedPath), {
    bigint: true,
  }).catch(() => {
    throw changedCollision();
  });
  if (!existingLeaf.isFile()) {
    throw new Error(
      `An image attachment already exists at ${requestedPath} and is not a regular file.`,
    );
  }
  const currentTarget = await resolveWorkspaceFile(rootPath, requestedPath, "read").catch(() => {
    throw changedCollision();
  });
  if (currentTarget.resolvedPath !== resolvedPath) {
    throw changedCollision();
  }
  const handle = await open(currentTarget.realTarget, "r").catch(() => {
    throw changedCollision();
  });
  try {
    const openedFile = await handle.stat({ bigint: true }).catch(() => {
      throw changedCollision();
    });
    if (!openedFile.isFile() || sameFsEntry(existingLeaf, openedFile) !== "same") {
      throw changedCollision();
    }
    const existing = await readFileHandleExact(handle, MAX_ASSET_WRITE_BYTES);
    if (Buffer.from(bytes).equals(existing.bytes)) return;
  } catch (error) {
    if (
      error instanceof BoundedFileReadChangedError ||
      error instanceof BoundedFileReadUnverifiableError ||
      error instanceof BoundedFileReadNotFileError
    ) {
      throw changedCollision();
    }
    if (!(error instanceof BoundedFileReadTooLargeError)) {
      throw error;
    }
  } finally {
    await handle.close();
  }
  throw new Error(`An image attachment already exists at ${requestedPath} with different content.`);
}

export async function readWorkspaceText(
  rootPath: string,
  relativePath: string,
): Promise<WorkspaceTextReadResult> {
  return orderedWorkspaceTextAccess.read(rootPath, relativePath);
}
