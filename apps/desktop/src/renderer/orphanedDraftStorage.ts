import { classifyEngineFilePathForRead } from "@dohc/security-contract/engine-path-floor";
import type { SetAsideDraftChange } from "../ipc/bridgeContract";
import { SET_ASIDE_DRAFT_VERSION, movedSetAsideDraft } from "../workspaces/movedSetAsideDraft";
import { bridge } from "./bridge";
import type { PendingTreeChange } from "./workbench/file-tree-optimistic";

export const ORPHANED_DRAFT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export type DraftRecoveryIdentity = {
  objectId: string;
  updateBase64: string;
  recordId?: string;
  reason?: "deleted";
};
type StoredOrphanedDraft = {
  id: number;
  workspaceId: string;
  path: string;
  text: string;
  capturedAtMs: number;
  recovery?: DraftRecoveryIdentity;
  versionId?: string;
};
const files = new Map<string, string>();
export function* draftFiles() {
  for (const [key, raw] of files) yield { key, raw, value: parse(raw) };
}
const fileListeners = new Set<() => void>();
const removalListeners = new Set<(id: number) => void>();
// Numeric handles belong to this renderer. Each durable recovery owns one file,
// so another window never rewrites a file holding this window's work.
const keys = new Map<number, string>();
const expected = new Map<number, string>();
const ownedKeys = new Set<string>();
const pending = new Map<number, number>();
const refused = new Set<number>();
let stopHearing: (() => void) | null = null;
let heldWhileListing: SetAsideDraftChange[] | null = null;
const inFlight = new Map<Promise<unknown>, readonly number[]>();
// Only a tracked path's draft may reach plaintext storage.
export function persistable(path: string): boolean {
  return classifyEngineFilePathForRead(path, bridge().platform).kind === "tracked";
}
function unsupportedVersion(value: unknown): boolean {
  // Missing versions are the original version 1 format. Leave unknown formats untouched.
  return (
    typeof value === "object" &&
    value !== null &&
    "version" in value &&
    value.version !== SET_ASIDE_DRAFT_VERSION
  );
}
function serialize(draft: StoredOrphanedDraft): string {
  return JSON.stringify({ ...draft, version: SET_ASIDE_DRAFT_VERSION });
}
function valid(value: unknown): value is StoredOrphanedDraft {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === "number" &&
    typeof row.workspaceId === "string" &&
    typeof row.path === "string" &&
    typeof row.text === "string" &&
    typeof row.capturedAtMs === "number" &&
    (row.recovery === undefined ||
      (typeof row.recovery === "object" &&
        row.recovery !== null &&
        "objectId" in row.recovery &&
        typeof row.recovery.objectId === "string" &&
        "updateBase64" in row.recovery &&
        typeof row.recovery.updateBase64 === "string" &&
        (!("recordId" in row.recovery) || typeof row.recovery.recordId === "string") &&
        (!("reason" in row.recovery) || row.recovery.reason === "deleted")))
  );
}
function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
const OPENED_KEY = "dohc.set-aside-edits.opened";
// When the person first opened each kept draft's workspace, by draft file.
// Losing this only makes dohc keep the drafts longer.
function openedTimes(): Partial<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(OPENED_KEY) ?? "{}");
    return typeof value === "object" && value !== null ? { ...value } : {};
  } catch {
    return {};
  }
}
// A time from before the draft was kept came from a clock that ran behind.
function openedAfterCapture(
  opened: Partial<Record<string, unknown>>,
  key: string,
  { capturedAtMs }: StoredOrphanedDraft,
): number | undefined {
  const at = opened[key];
  return typeof at === "number" && at >= capturedAtMs ? at : undefined;
}
/** The person has the workspace open, so its drafts' time to be kept starts now. */
export function startDraftRetention(workspaceId: string): void {
  const before = openedTimes();
  const times: Record<string, number> = {};
  for (const [key, raw] of files) {
    const row = parse(raw);
    if (!valid(row) || unsupportedVersion(row)) continue;
    const openedAtMs =
      openedAfterCapture(before, key, row) ??
      (row.workspaceId === workspaceId ? Date.now() : undefined);
    if (openedAtMs !== undefined) times[key] = openedAtMs;
  }
  try {
    localStorage.setItem(OPENED_KEY, JSON.stringify(times));
  } catch {
    // The next open starts the time instead.
  }
}
function notifyFiles(): void {
  for (const listener of [...fileListeners]) listener();
}
function apply(change: SetAsideDraftChange): void {
  // Text this window has not saved yet was not part of what the person agreed to lose.
  const agreed = change.workspaceRemoved
    ? [...keys].filter(
        ([id, key]) => key === change.key && !pending.has(id) && isStoredDraftCurrent(id),
      )
    : [];
  if (change.raw === null) files.delete(change.key);
  else files.set(change.key, change.raw);
  for (const [id] of agreed) {
    // Main deleted the file. Dismissing the draft here must not delete another window's copy.
    dropHandles(id);
    for (const listener of [...removalListeners]) listener(id);
  }
  notifyFiles();
}

/** Main deleted this draft with its workspace, so this window lets go of it too. */
export function onDraftRemovedWithWorkspace(listener: (id: number) => void): void {
  removalListeners.add(listener);
}

export function onDraftFilesChanged(listener: () => void): () => void {
  fileListeners.add(listener);
  return () => fileListeners.delete(listener);
}

function hear(): void {
  stopHearing ??= bridge().onSetAsideDraftChanged((change) => {
    if (heldWhileListing) heldWhileListing.push(change);
    else apply(change);
  });
}

export async function loadDraftFiles(): Promise<void> {
  heldWhileListing = [];
  try {
    hear();
    for (const { key, raw } of await bridge().listSetAsideDrafts({})) files.set(key, raw);
  } finally {
    const held = heldWhileListing;
    heldWhileListing = null;
    for (const change of held) apply(change);
  }
}

function send(
  ids: readonly number[],
  request: () => Promise<boolean>,
  onAnswer: (written: boolean) => void = () => undefined,
): Promise<boolean> {
  for (const id of ids) pending.set(id, (pending.get(id) ?? 0) + 1);
  const answer = (async () => {
    try {
      hear();
      return await request();
    } catch {
      return false;
    }
  })();
  const settled = answer.then((written) => {
    onAnswer(written);
    for (const id of ids) {
      const left = (pending.get(id) ?? 1) - 1;
      if (left > 0) pending.set(id, left);
      else {
        pending.delete(id);
        if (refused.has(id)) holdWhatTheFileHolds(id);
      }
    }
    inFlight.delete(settled);
    notifyFiles();
    return written;
  });
  inFlight.set(settled, ids);
  return settled;
}
function holdWhatTheFileHolds(id: number): void {
  const key = keys.get(id);
  const held = key === undefined ? undefined : files.get(key);
  if (held === undefined) expected.delete(id);
  else expected.set(id, held);
}
function removeIfCurrent(key: string | undefined, raw: string | undefined): void {
  if (key === undefined || raw === undefined) return;
  void send([], () => bridge().removeSetAsideDraft({ key, ifCurrent: raw }));
}

export function loadStoredDrafts(
  nowMs: number,
  options: { bindHandles?: boolean } = {},
): readonly StoredOrphanedDraft[] {
  const bind = options.bindHandles !== false;
  const result: StoredOrphanedDraft[] = [];
  const used = new Set<number>();
  const recoveries = new Set<string>();
  const opened = openedTimes();
  for (const [key, raw] of files) {
    const row = parse(raw);
    if (unsupportedVersion(row)) continue;
    if (!valid(row) || !persistable(row.path)) {
      if (bind) removeIfCurrent(key, raw);
      continue;
    }
    const capturedAtMs =
      Number.isFinite(row.capturedAtMs) && row.capturedAtMs > 0 ? row.capturedAtMs : nowMs;
    // Someone away for longer than this still finds the draft when they return.
    const openedAtMs = openedAfterCapture(opened, key, row);
    if (openedAtMs !== undefined && nowMs - openedAtMs >= ORPHANED_DRAFT_RETENTION_MS) {
      if (bind) removeIfCurrent(key, raw);
      continue;
    }
    if (row.recovery?.recordId !== undefined) {
      const identity = JSON.stringify([row.workspaceId, row.recovery.recordId]);
      if (recoveries.has(identity)) continue;
      recoveries.add(identity);
    }
    let id = row.id;
    if (!Number.isSafeInteger(id) || id <= 0 || id >= Number.MAX_SAFE_INTEGER || used.has(id)) {
      id = 1;
      while (used.has(id)) id++;
    }
    used.add(id);
    const restored = { ...row, id, capturedAtMs };
    if (bind) {
      keys.set(id, key);
      if (capturedAtMs === row.capturedAtMs) expected.set(id, raw);
      else {
        const normalized = serialize(restored);
        expected.set(id, normalized);
        void send([id], () =>
          bridge().writeSetAsideDraft({ key, raw: normalized, ifCurrent: raw }),
        );
      }
    }
    result.push(restored);
  }
  return result;
}
function write(
  draft: StoredOrphanedDraft,
  key: string,
  ifCurrent: string | null,
): Promise<boolean> {
  if (!persistable(draft.path)) return Promise.resolve(false);
  const raw = serialize(draft);
  keys.set(draft.id, key);
  expected.set(draft.id, raw);
  ownedKeys.add(key);
  return send(
    [draft.id],
    () => bridge().writeSetAsideDraft({ key, raw, ifCurrent }),
    (written) => {
      if (written) refused.delete(draft.id);
      else {
        refused.add(draft.id);
        ownedKeys.delete(key);
      }
    },
  );
}
export function storeDraft(draft: StoredOrphanedDraft): Promise<boolean> {
  return write(draft, crypto.randomUUID(), null);
}
export async function replaceStoredDraft(draft: StoredOrphanedDraft): Promise<boolean> {
  const key = keys.get(draft.id);
  const raw = expected.get(draft.id);
  // Restored files may also be in another window. Refine into this window's own copy.
  if (
    key !== undefined &&
    raw !== undefined &&
    ownedKeys.has(key) &&
    (pending.has(draft.id) || isStoredDraftCurrent(draft.id))
  )
    return write(draft, key, raw);
  const copy = crypto.randomUUID();
  if (!(await write(draft, copy, null))) {
    if (key !== undefined && keys.get(draft.id) === copy) {
      keys.set(draft.id, key);
      holdWhatTheFileHolds(draft.id);
    }
    return false;
  }
  removeIfCurrent(key, raw);
  if (key) ownedKeys.delete(key);
  return true;
}
export function isStoredDraftCurrent(id: number): boolean {
  const key = keys.get(id),
    raw = expected.get(id);
  return !refused.has(id) && key !== undefined && raw !== undefined && files.get(key) === raw;
}
export function isStoredDraftPending(id: number): boolean {
  return pending.has(id);
}
export function forgetStoredDraft(id: number): void {
  const key = keys.get(id);
  const raw = expected.get(id);
  const row = raw === undefined ? undefined : parse(raw);
  if (valid(row) && row.recovery?.recordId !== undefined) {
    // Separate windows can save the same reviewed record in separate files.
    for (const [copyKey, copyRaw] of files) {
      if (copyKey === key) continue;
      const copy = parse(copyRaw);
      if (
        valid(copy) &&
        !unsupportedVersion(copy) &&
        copy.workspaceId === row.workspaceId &&
        copy.recovery?.recordId === row.recovery.recordId &&
        copy.text === row.text &&
        copy.recovery.objectId === row.recovery.objectId &&
        copy.recovery.updateBase64 === row.recovery.updateBase64
      )
        removeIfCurrent(copyKey, copyRaw);
    }
  }
  removeIfCurrent(key, raw);
  dropHandles(id);
}
function dropHandles(id: number): void {
  const key = keys.get(id);
  if (key) ownedKeys.delete(key);
  keys.delete(id);
  expected.delete(id);
  refused.delete(id);
}
export function remapStoredDraftPaths(
  workspaceId: string,
  changes: readonly PendingTreeChange[],
): ReadonlySet<number> {
  const dropped = new Set<number>();
  const moving: number[] = [];
  for (const [id, key] of keys) {
    const held = expected.get(id);
    const moved = movedSetAsideDraft(held ?? files.get(key) ?? "", workspaceId, changes);
    if (moved === null) continue;
    moving.push(id);
    if (!persistable(moved.path)) {
      expected.delete(id);
      dropped.add(id);
    } else if (held !== undefined) expected.set(id, moved.raw);
  }
  if (changes.some((change) => change.kind === "file" || change.kind === "folder"))
    void send(
      moving,
      async () => {
        await bridge().moveSetAsideDrafts({ workspaceId, changes: [...changes] });
        return true;
      },
      (moved) => {
        if (!moved) for (const id of moving) refused.add(id);
      },
    );
  return dropped;
}
export async function storedDraftSettled(id: number): Promise<void> {
  while (pending.has(id))
    await Promise.all(
      [...inFlight].filter(([, ids]) => ids.includes(id)).map(([answer]) => answer),
    );
}
export async function draftFileWritesSettled(): Promise<void> {
  while (inFlight.size > 0) await Promise.all(inFlight.keys());
}
export function clearStoredDrafts(): void {
  files.clear();
  keys.clear();
  expected.clear();
  ownedKeys.clear();
  pending.clear();
  inFlight.clear();
  refused.clear();
  stopHearing?.();
  stopHearing = null;
}
