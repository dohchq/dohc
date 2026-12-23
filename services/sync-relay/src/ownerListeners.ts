import { ownerLogWaitGroup, type DiscussionActivityHub } from "./discussionActivity";
import { MAX_DISCUSSION_ACTIVITY_HOLD_MS } from "./wireLimits";

// Outlasts the longest read, so a computer still counts while it applies one
// answer and asks again. One that went away counts for at most this long.
const LISTEN_TTL_MS = MAX_DISCUSSION_ACTIVITY_HOLD_MS + 5_000;

/** One desktop sign-in of a workspace's owner. */
export interface OwnerListener {
  workspaceId: string;
  ownerId: string;
  sessionId: string;
}

interface Listening {
  ownerId: string;
  sessions: Map<string, number>;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Which of an owner's signed-in computers wait for changes to each workspace,
 * so a computer knows when another one would show its edits at once. It holds
 * no data and is never saved. Past a cap a computer is not counted, and edits
 * then arrive at the ordinary pace.
 */
export class OwnerListeners {
  private readonly workspaces = new Map<string, Listening>();
  private readonly owned = new Map<string, Set<string>>();
  private readonly maxWorkspaces: number;
  private readonly maxWorkspacesPerOwner: number;
  private readonly maxSessionsPerWorkspace: number;

  // The first two match the held reads a relay parks in total and per account.
  constructor(
    private readonly activity: Pick<DiscussionActivityHub, "wake">,
    caps: {
      maxWorkspaces?: number;
      maxWorkspacesPerOwner?: number;
      maxSessionsPerWorkspace?: number;
    } = {},
  ) {
    this.maxWorkspaces = caps.maxWorkspaces ?? 4_096;
    this.maxWorkspacesPerOwner = caps.maxWorkspacesPerOwner ?? 64;
    this.maxSessionsPerWorkspace = caps.maxSessionsPerWorkspace ?? 16;
  }

  /** Call only for an authorized read that holds a waiting slot. */
  listen({ workspaceId, ownerId, sessionId }: OwnerListener): void {
    let listening = this.workspaces.get(workspaceId);
    if (!listening) {
      const owned = this.owned.get(ownerId) ?? new Set();
      if (owned.size >= this.maxWorkspacesPerOwner || this.workspaces.size >= this.maxWorkspaces)
        return;
      listening = { ownerId, sessions: new Map() };
      this.workspaces.set(workspaceId, listening);
      this.owned.set(ownerId, owned.add(workspaceId));
    }
    const { sessions } = listening;
    const joined = !sessions.has(sessionId);
    if (joined && sessions.size >= this.maxSessionsPerWorkspace) return;
    sessions.set(sessionId, Date.now() + LISTEN_TTL_MS);
    this.schedule(workspaceId, listening);
    if (joined && sessions.size === 2) this.activity.wake(ownerLogWaitGroup(workspaceId));
  }

  /** Keeps a computer that already counts counted while it applies an answer. */
  refresh(listener: OwnerListener): void {
    if (this.workspaces.get(listener.workspaceId)?.sessions.has(listener.sessionId))
      this.listen(listener);
  }

  /** Whether another of the owner's computers listens. A computer that is not counted gets false. */
  anotherListens({ workspaceId, sessionId }: OwnerListener): boolean {
    const sessions = this.workspaces.get(workspaceId)?.sessions;
    return sessions !== undefined && sessions.size > 1 && sessions.has(sessionId);
  }

  endSession(ownerId: string, sessionId: string): void {
    this.end(ownerId, (id) => id === sessionId);
  }

  deleteAccount(ownerId: string): void {
    this.end(ownerId, () => true);
  }

  stats(): { workspaces: number; sessions: number } {
    let sessions = 0;
    for (const listening of this.workspaces.values()) sessions += listening.sessions.size;
    return { workspaces: this.workspaces.size, sessions };
  }

  private end(ownerId: string, ended: (sessionId: string) => boolean): void {
    for (const workspaceId of [...(this.owned.get(ownerId) ?? [])])
      this.drop(workspaceId, this.workspaces.get(workspaceId)!, ended);
  }

  // Only the computer left alone gets a different answer, so only then do the
  // waiting reads wake.
  private drop(
    workspaceId: string,
    listening: Listening,
    dropped: (sessionId: string, expiresAtMs: number) => boolean,
  ): void {
    const { ownerId, sessions } = listening;
    const before = sessions.size;
    for (const [sessionId, expiresAtMs] of sessions)
      if (dropped(sessionId, expiresAtMs)) sessions.delete(sessionId);
    if (sessions.size > 0) this.schedule(workspaceId, listening);
    else {
      clearTimeout(listening.timer);
      this.workspaces.delete(workspaceId);
      const owned = this.owned.get(ownerId)!;
      owned.delete(workspaceId);
      if (owned.size === 0) this.owned.delete(ownerId);
    }
    if (before > 1 && sessions.size === 1) this.activity.wake(ownerLogWaitGroup(workspaceId));
  }

  private schedule(workspaceId: string, listening: Listening): void {
    clearTimeout(listening.timer);
    const earliest = Math.min(...listening.sessions.values());
    listening.timer = setTimeout(
      () => {
        const nowMs = Date.now();
        this.drop(workspaceId, listening, (_, expiresAtMs) => expiresAtMs <= nowMs);
      },
      Math.max(0, earliest - Date.now()),
    );
    listening.timer.unref();
  }
}
