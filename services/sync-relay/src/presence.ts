import { randomInt, randomUUID } from "node:crypto";
import { WaiterRegistry } from "@dohc/service-http";

// The ephemeral awareness transport: presence, typing, and co-viewing. It is
// separate from the durable op log (storage.ts / sync_relay_log). Presence is
// last-writer, self-expiring, dropped on disconnect, and must never be
// journaled. Nothing in this module touches `storage`: it holds no sqlite
// handle, writes no row, and is lost entirely on relay restart. It rides the
// relay process a self-hoster already runs. If a proxy blocks the presence
// routes, chat and co-editing still work; only presence degrades.
//
// The transport is long-poll, not a websocket. A long-poll GET holds until a
// change or a bounded timeout, then returns a finite snapshot plus version
// cursor. A publisher heartbeats faster than the entry TTL to stay present;
// a peer polls with the last version and re-parks.
//
// Identity is never trusted from the client. The relay stamps each entry's
// `userId` from the authenticated Better Auth actor. Routes validate client
// state and project snapshots per viewer before sending them. Account IDs and
// transport client IDs remain internal to the hub.
//
// Everything in the hub is bounded and time-expired. A sweep timer removes
// entries past their TTL and reclaims empty scopes even if nothing touches
// them again, so a client that sprays unique topics and disconnects cannot
// grow memory. Hard caps sit on top: global and per-workspace scope/entry
// caps bound publishes, and global, per-scope, and per-actor caps bound parked
// long-poll waiters. Past a cap the hub refuses (PresenceCapacityError -> 429).

export interface PresenceEntry {
  // Server-derived: the authenticated actor's user id. Never client-supplied.
  userId: string;
  sessionId: string;
  shareId?: string;
  // Client-supplied per-connection id (device/tab) so one user with two tabs
  // is two entries, and a stale tab's entry expires independently.
  clientId: string;
  // Identity-free typing state or an awareness frame validated by the routes.
  state: unknown;
  updatedAtMs: number;
}

export interface PresenceSnapshot {
  // A poller passes this cursor back as `since`. It increases within a live scope.
  // Zero identifies a scope that hasn't had any peers yet.
  version: number;
  peers: PresenceEntry[];
}

export interface PresenceWaitOptions {
  holdMs: number;
  nowMs: number;
  signal?: AbortSignal;
  // Server-derived actor id, counted against the per-actor parked-waiter cap
  // so one authenticated user cannot exhaust the relay-wide waiter budget.
  actorId?: string;
}

export interface PresenceHubOptions {
  // How long an entry survives without a heartbeat. A vanished client (crash,
  // closed lid) is dropped after this window even if it never sent `leave`.
  entryTtlMs?: number;
  // Hard cap on distinct entries in one scope — bounds memory against a
  // misbehaving client spraying clientIds. Updates to existing entries are
  // always allowed; only new distinct entries past the cap are refused.
  maxEntriesPerScope?: number;
  maxScopes?: number;
  maxTotalEntries?: number;
  // Per-workspace (scope group) caps, so one workspace spraying topics cannot
  // starve every other tenant before the global caps bite.
  maxScopesPerGroup?: number;
  maxEntriesPerGroup?: number;
  // Caps on PARKED long-poll waiters: relay-wide, per scope, and per actor.
  maxTotalWaiters?: number;
  maxWaitersPerScope?: number;
  maxWaitersPerActor?: number;
  // How often the time-driven sweeper expires stale entries. Defaults to the
  // TTL clamped into [1s, 10s] so an abandoned entry outlives its TTL by at
  // most one sweep interval.
  sweepIntervalMs?: number;
  nowMs?: () => number;
  // Maps a scope key to its workspace group for the per-group caps. Defaults
  // to the `presenceScopeKey` layout below.
  groupOf?: (scopeKey: string) => string;
}

const DEFAULT_PRESENCE_ENTRY_TTL_MS = 30_000;
const DEFAULT_PRESENCE_MAX_ENTRIES_PER_SCOPE = 256;
const DEFAULT_PRESENCE_MAX_SCOPES = 16_384;
const DEFAULT_PRESENCE_MAX_TOTAL_ENTRIES = 65_536;
const DEFAULT_PRESENCE_MAX_SCOPES_PER_GROUP = 2_048;
const DEFAULT_PRESENCE_MAX_ENTRIES_PER_GROUP = 8_192;
const DEFAULT_PRESENCE_MAX_TOTAL_WAITERS = 4_096;
const DEFAULT_PRESENCE_MAX_WAITERS_PER_SCOPE = 512;
const DEFAULT_PRESENCE_MAX_WAITERS_PER_ACTOR = 64;

// Scope key shared by an owner (workspace route) and every share recipient
// (share route resolves the granter's workspaceId), so co-viewers of the same
// (workspace, topic) fan into one scope regardless of how they were
// authorized. NUL separators keep it unambiguous — the parse boundary
// (server.ts parseString) rejects control characters in every component, so
// no crafted workspaceId/topic can collide with another workspace's scope.
export function presenceScopeKey(workspaceId: string, topic: string): string {
  return `ws\u0000${workspaceId}\u0000${topic}`;
}

// The workspace component of a presenceScopeKey — the per-group cap bucket.
function presenceScopeGroup(scopeKey: string): string {
  const parts = scopeKey.split("\u0000");
  return parts.length >= 2 ? parts[1]! : scopeKey;
}

export class PresenceCapacityError extends Error {
  constructor(message = "presence scope is at capacity") {
    super(message);
    this.name = "PresenceCapacityError";
  }
}

interface Scope {
  group: string;
  entries: Map<string, PresenceEntry>;
  version: number;
  snapshot?: PresenceSnapshot;
}

interface GroupStats {
  scopes: number;
  entries: number;
}

function entryKey(userId: string, clientId: string): string {
  // NUL separator: the relay's parse boundary refuses control characters in
  // clientId (userId is server-derived), so the composite key is unambiguous.
  return `${userId}\u0000${clientId}`;
}

function samePresenceState(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => samePresenceState(v, b[i]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((k) => Object.hasOwn(right, k) && samePresenceState(left[k], right[k]));
}

export class PresenceHub {
  private readonly scopes = new Map<string, Scope>();
  private readonly groups = new Map<string, GroupStats>();
  private readonly waiters: WaiterRegistry<PresenceSnapshot>;
  private totalEntries = 0;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  private readonly entryTtlMs: number;
  private readonly maxEntriesPerScope: number;
  private readonly maxScopes: number;
  private readonly maxTotalEntries: number;
  private readonly maxScopesPerGroup: number;
  private readonly maxEntriesPerGroup: number;
  private readonly sweepIntervalMs: number;
  private readonly now: () => number;
  private readonly groupOf: (scopeKey: string) => string;

  constructor(options: PresenceHubOptions = {}) {
    this.entryTtlMs = options.entryTtlMs ?? DEFAULT_PRESENCE_ENTRY_TTL_MS;
    this.maxEntriesPerScope = options.maxEntriesPerScope ?? DEFAULT_PRESENCE_MAX_ENTRIES_PER_SCOPE;
    this.maxScopes = options.maxScopes ?? DEFAULT_PRESENCE_MAX_SCOPES;
    this.maxTotalEntries = options.maxTotalEntries ?? DEFAULT_PRESENCE_MAX_TOTAL_ENTRIES;
    this.maxScopesPerGroup = options.maxScopesPerGroup ?? DEFAULT_PRESENCE_MAX_SCOPES_PER_GROUP;
    this.maxEntriesPerGroup = options.maxEntriesPerGroup ?? DEFAULT_PRESENCE_MAX_ENTRIES_PER_GROUP;
    this.waiters = new WaiterRegistry({
      maxTotal: options.maxTotalWaiters ?? DEFAULT_PRESENCE_MAX_TOTAL_WAITERS,
      maxPerGroup: options.maxWaitersPerScope ?? DEFAULT_PRESENCE_MAX_WAITERS_PER_SCOPE,
      maxPerActor: options.maxWaitersPerActor ?? DEFAULT_PRESENCE_MAX_WAITERS_PER_ACTOR,
    });
    this.sweepIntervalMs =
      options.sweepIntervalMs ?? Math.max(1_000, Math.min(this.entryTtlMs, 10_000));
    this.now = options.nowMs ?? (() => Date.now());
    this.groupOf = options.groupOf ?? presenceScopeGroup;
  }

  // Publish (or refresh) this actor's presence in a scope. Returns the fresh
  // snapshot so the publisher immediately sees its peers. `userId` is the
  // server-derived actor id; the caller must never pass a client-claimed id.
  publish(
    scopeKey: string,
    userId: string,
    clientId: string,
    state: unknown,
    nowMs: number,
    shareId?: string,
  ): PresenceSnapshot {
    const existing = this.scopes.get(scopeKey);
    const pruned = existing ? this.prune(existing, nowMs) : false;
    const key = entryKey(userId, clientId);
    const prev = existing?.entries.get(key);
    // Enforce every entry cap before creating anything, so a refused publish
    // allocates nothing. Updates to existing entries are always allowed.
    if (!prev) {
      if ((existing?.entries.size ?? 0) >= this.maxEntriesPerScope) {
        throw new PresenceCapacityError();
      }
      if (this.totalEntries >= this.maxTotalEntries) {
        throw new PresenceCapacityError("relay presence is at capacity");
      }
      const group = this.groups.get(this.groupOf(scopeKey));
      if ((group?.entries ?? 0) >= this.maxEntriesPerGroup) {
        throw new PresenceCapacityError("workspace presence is at capacity");
      }
    }
    const scope = this.scopeFor(scopeKey); // may throw on the scope-count caps
    this.setEntry(scope, key, {
      userId,
      clientId,
      state,
      updatedAtMs: nowMs,
      shareId,
      sessionId: prev?.sessionId ?? randomUUID(),
    });
    if (!prev || pruned || prev.shareId !== shareId || !samePresenceState(prev.state, state)) {
      this.bump(scopeKey, scope);
    }
    return this.snapshotOf(scope);
  }

  // Explicit disconnect: remove this actor's entry now (not on TTL). Sent by
  // the client on unmount / blur / page-hide so peers see the departure
  // promptly rather than waiting out the TTL.
  leave(scopeKey: string, userId: string, clientId: string, nowMs: number): PresenceSnapshot {
    const scope = this.scopes.get(scopeKey);
    if (!scope) return { version: 0, peers: [] };
    // Bump on either removal (same pattern as snapshot()/wait()): a retried
    // leave whose own entry is already gone can still prune a different stale
    // peer here, and that departure must wake parked waiters too.
    const pruned = this.prune(scope, nowMs);
    const deleted = this.deleteEntry(scope, entryKey(userId, clientId));
    if (pruned || deleted) this.bump(scopeKey, scope);
    const snapshot = this.snapshotOf(scope);
    this.gc(scopeKey, scope);
    return snapshot;
  }

  snapshot(scopeKey: string, nowMs: number): PresenceSnapshot {
    const scope = this.scopes.get(scopeKey);
    if (!scope) return { version: 0, peers: [] };
    if (this.prune(scope, nowMs)) this.bump(scopeKey, scope);
    const snapshot = this.snapshotOf(scope);
    this.gc(scopeKey, scope);
    return snapshot;
  }

  // Long-poll: resolve immediately if the current cursor differs from `since`,
  // otherwise park until the next change or `holdMs`, then return the current
  // snapshot (the poller re-parks). Aborting the request (client disconnect)
  // resolves early and releases the parked slot. Parked waiters are capped —
  // beyond the caps this throws PresenceCapacityError instead of parking.
  wait(scopeKey: string, since: number, options: PresenceWaitOptions): Promise<PresenceSnapshot> {
    const scope = this.scopeFor(scopeKey); // may throw on the scope-count caps
    if (this.prune(scope, options.nowMs)) this.bump(scopeKey, scope);
    if (scope.version !== since) {
      const snapshot = this.snapshotOf(scope);
      this.gc(scopeKey, scope);
      return Promise.resolve(snapshot);
    }
    if (this.waiters.atCapacity(scopeKey, options.actorId)) {
      this.gc(scopeKey, scope);
      throw new PresenceCapacityError("too many parked presence polls");
    }
    return this.waiters
      .park(scopeKey, options.actorId, {
        holdMs: options.holdMs,
        signal: options.signal,
        settle: () => this.snapshotOf(scope),
      })
      .then((snapshot) => {
        this.gc(scopeKey, scope);
        return snapshot;
      });
  }

  deleteAccount(userId: string, workspaceIds: readonly string[]): void {
    const groups = new Set(workspaceIds);
    for (const [key, scope] of this.scopes) {
      let changed = false;
      for (const [entryKey, entry] of scope.entries)
        if (entry.userId === userId || groups.has(scope.group))
          changed = this.deleteEntry(scope, entryKey) || changed;
      if (changed) this.bump(key, scope);
      this.gc(key, scope);
    }
  }

  // Counts only live in-memory state.
  stats(): { scopes: number; entries: number; waiters: number } {
    return {
      scopes: this.scopes.size,
      entries: this.totalEntries,
      waiters: this.waiters.stats().waiters,
    };
  }

  // Stop the sweep timer (tests / orderly shutdown). Scopes remain readable;
  // a later publish restarts the sweeper.
  dispose(): void {
    this.stopSweeper();
  }

  private scopeFor(scopeKey: string): Scope {
    let scope = this.scopes.get(scopeKey);
    if (!scope) {
      const group = this.groupOf(scopeKey);
      if (this.scopes.size >= this.maxScopes) {
        throw new PresenceCapacityError("relay presence is at capacity");
      }
      const groupStats = this.groups.get(group);
      if ((groupStats?.scopes ?? 0) >= this.maxScopesPerGroup) {
        throw new PresenceCapacityError("workspace presence is at capacity");
      }
      scope = { group, entries: new Map(), version: 0 };
      this.scopes.set(scopeKey, scope);
      this.groupStatsFor(group).scopes += 1;
      this.ensureSweeper();
    }
    return scope;
  }

  private groupStatsFor(group: string): GroupStats {
    let stats = this.groups.get(group);
    if (!stats) {
      stats = { scopes: 0, entries: 0 };
      this.groups.set(group, stats);
    }
    return stats;
  }

  private setEntry(scope: Scope, key: string, entry: PresenceEntry): void {
    if (!scope.entries.has(key)) {
      this.totalEntries += 1;
      this.groupStatsFor(scope.group).entries += 1;
    }
    scope.entries.set(key, entry);
  }

  private deleteEntry(scope: Scope, key: string): boolean {
    if (!scope.entries.delete(key)) return false;
    this.totalEntries -= 1;
    const stats = this.groups.get(scope.group);
    if (stats) stats.entries -= 1;
    return true;
  }

  // Drop expired entries. Returns true if any were removed so the caller can
  // bump the version (peers learn of a TTL departure on their next poll).
  private prune(scope: Scope, nowMs: number): boolean {
    let removed = false;
    for (const [key, entry] of scope.entries) {
      if (nowMs - entry.updatedAtMs >= this.entryTtlMs) {
        this.deleteEntry(scope, key);
        removed = true;
      }
    }
    return removed;
  }

  private bump(scopeKey: string, scope: Scope): void {
    // Start a new scope at an independent cursor so a poll from before reclamation
    // sees its first peer. A global counter would reveal activity in other scopes.
    scope.version = scope.version === 0 ? randomInt(1, 2 ** 48) : scope.version + 1;
    scope.snapshot = undefined;
    if (this.waiters.waiting(scopeKey) === 0) return;
    this.waiters.wake(scopeKey, this.snapshotOf(scope));
  }

  private snapshotOf(scope: Scope): PresenceSnapshot {
    return (scope.snapshot ??= {
      version: scope.version,
      peers: [...scope.entries.values()].map((entry) => ({ ...entry })),
    });
  }

  // Reclaim an empty, unwatched scope so a workspace that opens and closes
  // thousands of docs never accumulates dead scope objects.
  private gc(scopeKey: string, scope: Scope): void {
    if (scope.entries.size !== 0 || this.waiters.waiting(scopeKey) !== 0) return;
    if (this.scopes.get(scopeKey) !== scope) return;
    this.scopes.delete(scopeKey);
    const stats = this.groups.get(scope.group);
    if (stats) {
      stats.scopes -= 1;
      if (stats.scopes <= 0 && stats.entries <= 0) this.groups.delete(scope.group);
    }
    if (this.scopes.size === 0) this.stopSweeper();
  }

  // TIME-DRIVEN expiry: runs on a timer so entries past their TTL are removed
  // and empty scopes reclaimed even when nothing ever touches the scope again
  // (the lazy prune in publish/snapshot/wait only helps scopes still in use).
  private sweep(): void {
    const nowMs = this.now();
    for (const [scopeKey, scope] of [...this.scopes]) {
      if (this.prune(scope, nowMs)) this.bump(scopeKey, scope);
      this.gc(scopeKey, scope);
    }
  }

  private ensureSweeper(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweep(), this.sweepIntervalMs);
    // The sweeper must never keep the process alive on its own.
    this.sweepTimer.unref();
  }

  private stopSweeper(): void {
    if (!this.sweepTimer) return;
    clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }
}
