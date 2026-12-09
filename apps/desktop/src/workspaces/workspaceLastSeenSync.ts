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
): { actorKey: string; remote: ResolvedRemoteTarget | null } {
  const credentials = session?.credentials ?? null;
  const actorKey = lastSeenActorKey(credentials);
  if (!session || !credentials?.relayUrl) return { actorKey, remote: null };
  const shareView = workspace.shareView;
  if (shareView && shareViewIsPresent(shareView)) {
    const remoteWorkspaceId = shareView.membersWorkspaceId;
    if (remoteWorkspaceId && !shareView.ended && joinedByAccount(shareView, credentials)) {
      return { actorKey, remote: { actorKey, remoteWorkspaceId, session } };
    }
    return { actorKey, remote: null };
  }
  if (workspace.remote && workspaceRemoteMatchesCredentials(workspace.remote, credentials)) {
    return {
      actorKey,
      remote: { actorKey, remoteWorkspaceId: workspace.workspaceId, session },
    };
  }
  return { actorKey, remote: null };
}

function parseRelayCursorBody(
  body: unknown,
): { ok: true; cursor: WorkspaceLastSeenCursor | null } | { ok: false } {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { ok: false };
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

  async function pushCursorNow(
    workspace: LastSeenWorkspace,
    target: ResolvedRemoteTarget,
    cursor: WorkspaceLastSeenCursor,
  ): Promise<void> {
    const response = await relayFetch(target, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cursor }),
    });
    if (!response) return;
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return;
    }
    const parsed = parseRelayCursorBody(body);
    if (!parsed.ok || parsed.cursor === null) return;
    try {
      const { previous, cursor: merged } = await updateWorkspaceLastSeen(
        workspace,
        target.actorKey,
        (existing) =>
          mergeLastSeenCursors(existing, parsed.cursor, nowMs() + LAST_SEEN_FUTURE_SKEW_MS),
      );
      if (!cursorsEqual(previous, merged)) options.onChanged(workspace.workspaceId);
    } catch (error) {
      if (!(error instanceof LocalStateUnavailableError)) {
        options.onError("[desktop] saving merged last-seen cursor failed:", error);
      }
    }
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
      const response = await relayFetch(target);
      if (!response) return;
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return;
      }
      const parsed = parseRelayCursorBody(body);
      if (!parsed.ok) return;
      const remoteCursor = parsed.cursor;
      let pushCandidate: WorkspaceLastSeenCursor | null = null;
      try {
        const { previous, cursor: merged } = await updateWorkspaceLastSeen(
          workspace,
          target.actorKey,
          (local) => {
            const maxAtMs = nowMs() + LAST_SEEN_FUTURE_SKEW_MS;
            if (remoteCursor === null && local === null) {
              return markWorkspaceSeen(null, nowMs(), maxAtMs);
            }
            return mergeLastSeenCursors(local, remoteCursor, maxAtMs);
          },
        );
        if (!cursorsEqual(previous, merged)) options.onChanged(workspace.workspaceId);
        if (merged !== null && !cursorsEqual(merged, remoteCursor)) {
          pushCandidate = merged;
        }
      } catch (error) {
        if (!(error instanceof LocalStateUnavailableError)) {
          options.onError("[desktop] saving synced last-seen cursor failed:", error);
        }
      }
      if (pushCandidate !== null) schedulePush(workspace, target, pushCandidate);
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
    ): Promise<WorkspaceLastSeenCursor | null> {
      const session = await options.session();
      const { actorKey, remote } = resolveTarget(workspace, session);
      let local: WorkspaceLastSeenCursor | null = null;
      try {
        local = await readWorkspaceLastSeen(workspace.rootPath, actorKey);
      } catch (error) {
        if (!(error instanceof LocalStateUnavailableError)) throw error;
        return null;
      }
      if (remote !== null) {
        if (readOptions.refresh !== false) void pullFromRelay(workspace, remote);
        return local;
      }
      if (local !== null) return local;
      // Local-only workspace: initialize baseline to now so pre-feature history does not flood Home.
      const maxAtMs = nowMs() + LAST_SEEN_FUTURE_SKEW_MS;
      const baseline = markWorkspaceSeen(null, nowMs(), maxAtMs);
      try {
        const { cursor } = await updateWorkspaceLastSeen(
          workspace,
          actorKey,
          (existing) => existing ?? baseline,
        );
        return cursor;
      } catch (error) {
        if (error instanceof LocalStateUnavailableError) return baseline;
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

    dispose(): void {
      for (const timer of pushTimers.values()) clearTimeout(timer);
      pushTimers.clear();
      pushWork.clear();
    },
  };
}
