import { classifyEngineFilePathForRead } from "@dohc/security-contract/engine-path-floor";
import type { MomentAuthor } from "@dohc/workspace-contracts/engine";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import type { RelayMaterializedPath } from "@dohc/workspace-contracts/relay";
import { WYSIWYG_MARKDOWN_THRESHOLD_BYTES } from "./workspaceTextLimits";

export interface BackgroundLiveStartIdentity {
  versionId: string;
  objectId: string;
}

export interface BackgroundLiveStart {
  note(workspaceId: string, paths: readonly string[]): void;
  pulled(workspaceId: string, paths: readonly string[]): void;
  retry(workspaceId: string): void;
  drop(workspaceId?: string): Promise<void>;
  pause(): Promise<void>;
  resume(): void;
  stop(): Promise<void>;
}

export interface BackgroundLiveStartOptions {
  eligible(workspaceId: string): boolean;
  noteIdentity(workspaceId: string, path: string): Promise<BackgroundLiveStartIdentity | null>;
  showsOnPhone(workspaceId: string): Promise<boolean | null>;
  catchUp(workspaceId: string, signal: AbortSignal): Promise<boolean>;
  relayLiveNotes(workspaceId: string, signal: AbortSignal): Promise<ReadonlySet<string> | null>;
  noteBytes(workspaceId: string, path: string): Promise<number | null>;
  isLossyNote(workspaceId: string, path: string): Promise<boolean>;
  writtenOnlyByThisAccount(workspaceId: string, objectId: string): Promise<boolean>;
  start(workspaceId: string, path: string): Promise<void>;
  onError(message: string, error: unknown): void;
  quietMs?: number;
  maxWaitMs?: number;
  gapMs?: number;
}

export function syncedNotePaths(paths: readonly RelayMaterializedPath[]): string[] {
  return paths
    .filter((c) => c.versionId === "main" && c.operation === "write" && c.contentKind === "text")
    .map((c) => c.path);
}

export function writtenOnlyBy(
  authors: readonly MomentAuthor[] | undefined,
  userId: string,
): boolean {
  return (authors ?? []).every((author) => {
    switch (author.kind) {
      case "unattributed":
        return true;
      case "human":
        return author.humanId === userId && (author.onBehalfOf ?? userId) === userId;
      case "agent":
      case "automation":
        return author.onBehalfOf === userId;
      default:
        return false;
    }
  });
}

export const BACKGROUND_LIVE_START_MAX_QUEUED = 32;
export const BACKGROUND_LIVE_START_REMEMBERED = 1024;

interface QueuedNote {
  workspaceId: string;
  path: string;
  pulled: boolean;
}

interface InFlight {
  note: QueuedNote;
  cancel: AbortController;
  ended: Promise<void>;
}

const keyOf = (workspaceId: string, path: string) => `${workspaceId}\u0000${path}`;
const identityKeyOf = (workspaceId: string, id: BackgroundLiveStartIdentity) =>
  `${workspaceId}\u0000${id.versionId}\u0000${id.objectId}`;

export function createBackgroundLiveStart(
  options: BackgroundLiveStartOptions,
): BackgroundLiveStart {
  const quietMs = options.quietMs ?? 5_000;
  const maxWaitMs = options.maxWaitMs ?? 60_000;
  const gapMs = options.gapMs ?? 1_000;
  const queued = new Map<string, QueuedNote>();
  const deferred = new Map<string, QueuedNote>();
  const started = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline = 0;
  let notBefore = 0;
  let quietUntil = 0;
  let inFlight: InFlight | undefined;
  let paused = false;
  let stopped = false;

  function schedule(delayMs: number): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      runOne();
    }, delayMs);
    timer.unref?.();
  }

  function scheduleNext(): void {
    const now = Date.now();
    schedule(Math.max(0, notBefore - now, Math.min(quietUntil, deadline) - now));
  }

  function remember(key: string): void {
    started.delete(key);
    started.add(key);
    if (started.size > BACKGROUND_LIVE_START_REMEMBERED)
      started.delete(started.values().next().value!);
  }

  function defer(note: QueuedNote): void {
    if (stopped || paused) return;
    const key = keyOf(note.workspaceId, note.path);
    if (deferred.has(key) || deferred.size < BACKGROUND_LIVE_START_MAX_QUEUED)
      deferred.set(key, note);
  }

  async function startNote(note: QueuedNote, cancel: AbortSignal): Promise<void> {
    const { workspaceId, path } = note;
    const cancelled = new Promise<typeof cancel>((resolve) =>
      cancel.addEventListener("abort", () => resolve(cancel), { once: true }),
    );
    const unlessCancelled = async <T>(answer: Promise<T>): Promise<T | typeof cancel> =>
      await Promise.race([answer, cancelled]);

    if (!options.eligible(workspaceId)) return;
    const identity = await unlessCancelled(options.noteIdentity(workspaceId, path));
    if (!identity || identity instanceof AbortSignal) return;
    const identityKey = identityKeyOf(workspaceId, identity);
    const sameNote = (other: BackgroundLiveStartIdentity | null | AbortSignal) =>
      !!other &&
      !(other instanceof AbortSignal) &&
      identityKeyOf(workspaceId, other) === identityKey;
    if (started.has(identityKey)) return;
    const shown = await unlessCancelled(options.showsOnPhone(workspaceId));
    if (shown === null) return defer(note);
    if (shown !== true || cancel.aborted || !options.eligible(workspaceId)) return;
    const liveOnRelay = await unlessCancelled(options.relayLiveNotes(workspaceId, cancel));
    if (liveOnRelay === null) return defer(note);
    if (liveOnRelay instanceof AbortSignal || liveOnRelay.has(identity.objectId)) return;
    const caughtUp = await unlessCancelled(options.catchUp(workspaceId, cancel));
    if (caughtUp === false) return defer(note);
    if (caughtUp !== true) return;
    const bytes = await unlessCancelled(options.noteBytes(workspaceId, path));
    if (typeof bytes !== "number" || bytes > WYSIWYG_MARKDOWN_THRESHOLD_BYTES) return;
    if ((await unlessCancelled(options.isLossyNote(workspaceId, path))) !== false) return;
    if (!sameNote(await unlessCancelled(options.noteIdentity(workspaceId, path)))) return;
    if (
      note.pulled &&
      (await unlessCancelled(options.writtenOnlyByThisAccount(workspaceId, identity.objectId))) !==
        false
    )
      return;
    if (cancel.aborted || !options.eligible(workspaceId)) return;
    await options.start(workspaceId, path);
    if (sameNote(await options.noteIdentity(workspaceId, path).catch(() => null)))
      remember(identityKey);
  }

  function runOne(): void {
    const next = queued.entries().next();
    if (stopped || paused || next.done) return;
    const [key, note] = next.value;
    queued.delete(key);
    const cancel = new AbortController();
    const ended = startNote(note, cancel.signal)
      .catch((error: unknown) => {
        options.onError(`[desktop] background live start of ${note.path} failed:`, error);
      })
      .finally(() => {
        inFlight = undefined;
        notBefore = Date.now() + gapMs;
        if (stopped || paused) return;
        if (queued.size > 0) scheduleNext();
        else deadline = 0;
      });
    inFlight = { note, cancel, ended };
  }

  async function drop(workspaceId?: string): Promise<void> {
    for (const map of [queued, deferred])
      for (const [key, note] of map)
        if (workspaceId === undefined || note.workspaceId === workspaceId) map.delete(key);
    if (queued.size === 0) {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      deadline = 0;
    }
    const current = inFlight;
    if (!current || (workspaceId !== undefined && current.note.workspaceId !== workspaceId)) return;
    current.cancel.abort();
    await current.ended;
  }

  function enqueue(workspaceId: string, notes: readonly Omit<QueuedNote, "workspaceId">[]): void {
    if (stopped || paused || !options.eligible(workspaceId)) return;
    const before = queued.size;
    let accepted = false;
    for (const { path, pulled } of notes) {
      if (liveDocumentKindForPath(path) !== "richdoc") continue;
      if (classifyEngineFilePathForRead(path, process.platform).kind !== "tracked") continue;
      const key = keyOf(workspaceId, path);
      const starting =
        inFlight && keyOf(inFlight.note.workspaceId, inFlight.note.path) === key
          ? inFlight.note
          : undefined;
      if (pulled && starting) starting.pulled = true;
      const existing = queued.get(key);
      if (!existing && queued.size >= BACKGROUND_LIVE_START_MAX_QUEUED) continue;
      accepted = true;
      const wasPulled =
        existing?.pulled === true ||
        deferred.get(key)?.pulled === true ||
        starting?.pulled === true;
      deferred.delete(key);
      queued.set(key, { workspaceId, path, pulled: pulled || wasPulled });
    }
    if (!accepted) return;
    quietUntil = Date.now() + quietMs;
    if (before === 0 && deadline === 0) deadline = Date.now() + maxWaitMs;
    if (inFlight) return;
    scheduleNext();
  }

  const liveStart: BackgroundLiveStart = {
    note(workspaceId, paths) {
      enqueue(
        workspaceId,
        paths.map((path) => ({ path, pulled: false })),
      );
    },
    pulled(workspaceId, paths) {
      enqueue(
        workspaceId,
        paths.map((path) => ({ path, pulled: true })),
      );
    },
    retry(workspaceId) {
      if (stopped || paused || inFlight?.note.workspaceId === workspaceId || deferred.size === 0)
        return;
      if (queued.size >= BACKGROUND_LIVE_START_MAX_QUEUED) return;
      const notes = [...deferred.values()].filter((e) => e.workspaceId === workspaceId);
      if (notes.length > 0) enqueue(workspaceId, notes);
    },
    drop,
    async pause() {
      paused = true;
      await drop();
    },
    resume() {
      paused = false;
    },
    async stop() {
      stopped = true;
      await drop();
    },
  };
  return liveStart;
}
