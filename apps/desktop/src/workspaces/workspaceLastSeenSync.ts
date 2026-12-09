import {
  LAST_SEEN_FUTURE_SKEW_MS,
  cursorsEqual,
  markObjectSeen,
  markWorkspaceSeen,
  mergeLastSeenCursors,
  parseWorkspaceLastSeenCursor,
  type WorkspaceLastSeenCursor,
} from "@dohc/workspace-contracts/last-seen";
import { RelayUnauthorizedError, type SyncRelayConnection } from "@dohc/workspace-contracts/relay";
import type { CloudCredentials } from "./cloudCredentialStore";
import { workspaceRemoteMatchesCredentials } from "./chatRelayIdentity";
import { relayRequest } from "./relayRequest";
import type { RegistryEntry } from "./registryStore";
import { RELAY_FETCH_TIMEOUT_MS } from "./sharedChannels";
import { shareViewIsPresent } from "./shareViewMarker";
import { joinedByAccount } from "./shareWriteGate";
import {
  lastSeenActorKey,
  readWorkspaceLastSeen,
  updateWorkspaceLastSeen,
} from "./workspaceLastSeenStore";
import { LocalStateUnavailableError, type LocalStateWorkspace } from "./workspaceLocalState";

export type LastSeenMarkScope =
  | { kind: "workspace"; atMs: number }
  | { kind: "object"; key: string; atMs: number };

export interface LastSeenSession {
  credentials: CloudCredentials;
  relay: SyncRelayConnection;
  unauthorized(): Promise<void>;
}

export type LastSeenWorkspace = LocalStateWorkspace & Pick<RegistryEntry, "remote" | "shareView">;

interface ResolvedRemoteTarget {
  actorKey: string;
  remoteWorkspaceId: string;
  session: LastSeenSession;
}

const DEFAULT_PUSH_DEBOUNCE_MS = 300;

function resolveTarget(
  workspace: LastSeenWorkspace,
  session: LastSeenSession | null,
): { actorKey: string; actorUserId: string | null; remote: ResolvedRemoteTarget | null } {
  const credentials = session?.credentials ?? null;
  const actorKey = lastSeenActorKey(credentials);
  const actorUserId = credentials?.userId ?? null;
  if (!session || !credentials?.relayUrl) return { actorKey, actorUserId, remote: null };
  const shareView = workspace.shareView;
  if (shareView && shareViewIsPresent(shareView)) {
    const remoteWorkspaceId = shareView.membersWorkspaceId;
    if (remoteWorkspaceId && !shareView.ended && joinedByAccount(shareView, credentials)) {
      return { actorKey, actorUserId, remote: { actorKey, remoteWorkspaceId, session } };
    }
    return { actorKey, actorUserId, remote: null };
  }
  if (workspace.remote && workspaceRemoteMatchesCredentials(workspace.remote, credentials)) {
    return {
      actorKey,
      actorUserId,
      remote: { actorKey, remoteWorkspaceId: workspace.workspaceId, session },
    };
  }
  return { actorKey, actorUserId, remote: null };
}

async function readRelayCursorResponse(
  response: Response | null,
): Promise<{ ok: true; cursor: WorkspaceLastSeenCursor | null } | { ok: false }> {
  if (!response) return { ok: false };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false };
  const record = body as Record<string, unknown>;
  if (record.cursor === null) return { ok: true, cursor: null };
  const parsed = parseWorkspaceLastSeenCursor(record.cursor);
  return parsed.ok ? { ok: true, cursor: parsed.cursor } : { ok: false };
}

export function createWorkspaceLastSeenSync(options: {
  session(): Promise<LastSeenSession | null>;
  onChanged(workspaceId: string): void;
  onError(message: string, error: unknown): void;
  nowMs?: () => number;
  timeoutMs?: number;
  pushDebounceMs?: number;
}) {
  const nowMs = options.nowMs ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? RELAY_FETCH_TIMEOUT_MS;
  const pushDebounceMs = options.pushDebounceMs ?? DEFAULT_PUSH_DEBOUNCE_MS;

  const inFlightPulls = new Map<string, Promise<void>>();
  const pushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pushWork = new Map<string, () => Promise<void>>();

  async function relayFetch(
    target: ResolvedRemoteTarget,
    init?: RequestInit,
  ): Promise<Response | null> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new TypeError("timeout")), timeoutMs);
    timer.unref?.();
    try {
      return await relayRequest({
        relay: target.session.relay,
        path: `/sync/account/workspaces/${encodeURIComponent(target.remoteWorkspaceId)}/last-seen`,
        init: { ...init, signal: deadline.signal },
        label: "Last seen",
      });
    } catch (error) {
      if (error instanceof RelayUnauthorizedError) {
        await target.session.unauthorized();
      } else {
        options.onError("[desktop] syncing last-seen cursor failed:", error);
      }
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function persistMerged(
    workspace: LastSeenWorkspace,
    actorKey: string,
    update: (existing: WorkspaceLastSeenCursor | null) => WorkspaceLastSeenCursor | null,
  ): Promise<WorkspaceLastSeenCursor | null> {
    try {
      const { cursor, changed } = await updateWorkspaceLastSeen(workspace, actorKey, update);
      if (changed) options.onChanged(workspace.workspaceId);
      return cursor;
    } catch (error) {
      if (!(error instanceof LocalStateUnavailableError)) {
        options.onError("[desktop] saving synced last-seen cursor failed:", error);
      }
      return null;
    }
  }

  async function pushCursorNow(
    workspace: LastSeenWorkspace,
    target: ResolvedRemoteTarget,
    cursor: WorkspaceLastSeenCursor,
  ): Promise<void> {
    const parsed = await readRelayCursorResponse(
      await relayFetch(target, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cursor }),
      }),
    );
    if (!parsed.ok || parsed.cursor === null) return;
    await persistMerged(workspace, target.actorKey, (existing) =>
      mergeLastSeenCursors(existing, parsed.cursor, nowMs() + LAST_SEEN_FUTURE_SKEW_MS),
    );
  }

  function schedulePush(
    workspace: LastSeenWorkspace,
    target: ResolvedRemoteTarget,
    cursor: WorkspaceLastSeenCursor,
  ): void {
    const key = `${workspace.workspaceId}\0${target.actorKey}`;
    const existing = pushTimers.get(key);
    if (existing !== undefined) clearTimeout(existing);
    const run = async () => {
      pushTimers.delete(key);
      pushWork.delete(key);
      await pushCursorNow(workspace, target, cursor);
    };
    pushWork.set(key, run);
    const timer = setTimeout(() => void run(), pushDebounceMs);
    timer.unref?.();
    pushTimers.set(key, timer);
  }

  function pullFromRelay(
    workspace: LastSeenWorkspace,
    target: ResolvedRemoteTarget,
  ): Promise<void> {
    const key = `${workspace.workspaceId}\0${target.actorKey}`;
    const existing = inFlightPulls.get(key);
    if (existing) return existing;
    const run = (async () => {
      const parsed = await readRelayCursorResponse(await relayFetch(target));
      if (!parsed.ok) {
        // Offline or server lacks /last-seen: initialize a local baseline if none exists yet so
        // local-first tracking works immediately and merges monotonically when the relay returns.
        await persistMerged(
          workspace,
          target.actorKey,
          (local) => local ?? markWorkspaceSeen(null, nowMs(), nowMs() + LAST_SEEN_FUTURE_SKEW_MS),
        );
        return;
      }
      const remoteCursor = parsed.cursor;
      const merged = await persistMerged(workspace, target.actorKey, (local) => {
        const maxAtMs = nowMs() + LAST_SEEN_FUTURE_SKEW_MS;
        if (remoteCursor === null && local === null) {
          return markWorkspaceSeen(null, nowMs(), maxAtMs);
        }
        return mergeLastSeenCursors(local, remoteCursor, maxAtMs);
      });
      if (merged !== null && !cursorsEqual(merged, remoteCursor)) {
        schedulePush(workspace, target, merged);
      }
    })().finally(() => {
      if (inFlightPulls.get(key) === run) inFlightPulls.delete(key);
    });
    inFlightPulls.set(key, run);
    return run;
  }

  return {
    async getLastSeen(
      workspace: LastSeenWorkspace,
      readOptions: { refresh?: boolean } = {},
    ): Promise<{ cursor: WorkspaceLastSeenCursor | null; actorUserId: string | null }> {
      const session = await options.session();
      const { actorKey, actorUserId, remote } = resolveTarget(workspace, session);
      let local: WorkspaceLastSeenCursor | null = null;
      try {
        local = await readWorkspaceLastSeen(workspace.rootPath, actorKey);
      } catch (error) {
        if (!(error instanceof LocalStateUnavailableError)) throw error;
        return { cursor: null, actorUserId };
      }
      if (remote !== null) {
        if (readOptions.refresh !== false) void pullFromRelay(workspace, remote);
        return { cursor: local, actorUserId };
      }
      if (local !== null) return { cursor: local, actorUserId };
      const maxAtMs = nowMs() + LAST_SEEN_FUTURE_SKEW_MS;
      const baseline = markWorkspaceSeen(null, nowMs(), maxAtMs);
      try {
        const { cursor } = await updateWorkspaceLastSeen(
          workspace,
          actorKey,
          (existing) => existing ?? baseline,
        );
        return { cursor, actorUserId };
      } catch (error) {
        if (error instanceof LocalStateUnavailableError) return { cursor: baseline, actorUserId };
        throw error;
      }
    },

    async markLastSeen(
      workspace: LastSeenWorkspace,
      scope: LastSeenMarkScope,
    ): Promise<WorkspaceLastSeenCursor> {
      const session = await options.session();
      const { actorKey, remote } = resolveTarget(workspace, session);
      const maxAtMs = nowMs() + LAST_SEEN_FUTURE_SKEW_MS;
      const apply = (existing: WorkspaceLastSeenCursor | null): WorkspaceLastSeenCursor =>
        scope.kind === "workspace"
          ? markWorkspaceSeen(existing, scope.atMs, maxAtMs)
          : markObjectSeen(existing, scope.key, scope.atMs, maxAtMs);
      let saved: WorkspaceLastSeenCursor;
      try {
        const result = await updateWorkspaceLastSeen(workspace, actorKey, apply);
        saved = result.cursor!;
        if (result.changed) options.onChanged(workspace.workspaceId);
      } catch (error) {
        if (error instanceof LocalStateUnavailableError) {
          saved = apply(null);
        } else {
          throw error;
        }
      }
      if (remote !== null) schedulePush(workspace, remote, saved);
      return saved;
    },

    async flush(): Promise<void> {
      const pending = [...pushWork.values()];
      for (const timer of pushTimers.values()) clearTimeout(timer);
      pushTimers.clear();
      pushWork.clear();
      await Promise.all(pending.map((run) => run()));
      await Promise.all([...inFlightPulls.values()]);
    },
  };
}
