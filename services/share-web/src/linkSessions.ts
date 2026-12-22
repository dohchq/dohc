import { createHash, timingSafeEqual } from "node:crypto";

export const DEFAULT_MAX_SESSIONS = 10_000;
const MAX_SESSIONS_PER_GRANT = 512;
const MAX_DIRECT_MCP_SESSIONS_PER_IP = 64;
const DIRECT_MCP_SESSION_IDLE_MS = 30 * 60 * 1_000;
export const LINK_SESSION_RENEWAL_GRACE_MS = 7 * 24 * 60 * 60 * 1_000;

interface LinkSession {
  readonly grantId: string;
  capabilityToken: string;
  expiresAtMs: number;
}

export interface ShareWebSession extends LinkSession {
  discriminator: string;
  createdAtMs: number;
  /** The session as the browser's cookie should hold it, for a share-web that starts without this one's memory. */
  sealed?: string;
}

/**
 * A direct share-link MCP session: authenticated by the link secret in
 * `/mcp/s/<secret>`, with its own random profile secret so separate link
 * callers remain distinct principals on the relay.
 */
export interface DirectMcpSession extends LinkSession {
  id: string;
  secretHash: string;
  readonly clientIpHash: string;
  discriminator: string;
  profileSecret: string;
  lastUsedAtMs: number;
  inFlight: number;
  idleWaiters: Set<() => void>;
}

type TimeHeapEntry = { atMs: number; key: string };

class TimeMinHeap {
  private readonly items: TimeHeapEntry[] = [];

  get length(): number {
    return this.items.length;
  }

  push(atMs: number, key: string): void {
    this.items.push({ atMs, key });
    this.siftUp(this.items.length - 1);
  }

  peek(): TimeHeapEntry | undefined {
    return this.items[0];
  }

  pop(): TimeHeapEntry | undefined {
    const top = this.items[0];
    if (!top) return undefined;
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  rebuild(entries: Iterable<TimeHeapEntry>): void {
    this.items.length = 0;
    for (const entry of entries) this.items.push(entry);
    for (let i = Math.floor(this.items.length / 2) - 1; i >= 0; i--) {
      this.siftDown(i);
    }
  }

  private siftUp(index: number): void {
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.items[parent]!.atMs <= this.items[index]!.atMs) break;
      const tmp = this.items[parent]!;
      this.items[parent] = this.items[index]!;
      this.items[index] = tmp;
      index = parent;
    }
  }

  private siftDown(index: number): void {
    const len = this.items.length;
    for (;;) {
      const left = index * 2 + 1;
      const right = left + 1;
      let smallest = index;
      if (left < len && this.items[left]!.atMs < this.items[smallest]!.atMs) smallest = left;
      if (right < len && this.items[right]!.atMs < this.items[smallest]!.atMs) smallest = right;
      if (smallest === index) break;
      const tmp = this.items[smallest]!;
      this.items[smallest] = this.items[index]!;
      this.items[index] = tmp;
      index = smallest;
    }
  }
}

/** Session keys by one field of their sessions, oldest first. `HeldSessions.set` keeps each to `max`. */
class KeyGroups<S> {
  readonly keysByName = new Map<string, Set<string>>();

  constructor(
    readonly nameOf: (session: S) => string,
    readonly max: number,
  ) {}

  /** Adds the key as its group's newest, or moves it there. */
  add(key: string, session: S): void {
    const name = this.nameOf(session);
    let keys = this.keysByName.get(name);
    if (!keys) this.keysByName.set(name, (keys = new Set()));
    keys.delete(key);
    keys.add(key);
  }

  remove(key: string, session: S): void {
    const name = this.nameOf(session);
    const keys = this.keysByName.get(name);
    if (keys?.delete(key) && keys.size === 0) this.keysByName.delete(name);
  }
}

/** A time each session carries. The session lapses once that time is more than `keptMs` ago. */
class Deadline<S> {
  readonly heap = new TimeMinHeap();

  constructor(
    readonly timeOf: (session: S) => number,
    readonly keptMs: number,
  ) {}
}

/**
 * Sessions by key, oldest first, within their caps. Callers get the stored object itself, and a
 * renewal changes that object, so everyone holding a session sees its new capability.
 */
class HeldSessions<S extends LinkSession> {
  private readonly sessions = new Map<string, { session: S; order: number }>();
  private readonly byGrant = new KeyGroups<S>((session) => session.grantId, MAX_SESSIONS_PER_GRANT);
  private readonly expiry = new Deadline<S>(
    (session) => session.expiresAtMs,
    LINK_SESSION_RENEWAL_GRACE_MS,
  );
  private readonly groups: readonly KeyGroups<S>[];
  private readonly deadlines: readonly Deadline<S>[];
  private nextOrder = 0;

  constructor(
    private readonly max: number,
    byAddress?: KeyGroups<S>,
    private readonly idle?: Deadline<S>,
  ) {
    this.groups = byAddress ? [byAddress, this.byGrant] : [this.byGrant];
    this.deadlines = idle ? [this.expiry, idle] : [this.expiry];
  }

  /**
   * Makes room first: removes lapsed sessions, then the oldest in a full address or Grant, then the
   * oldest in the largest Grant.
   */
  set(key: string, session: S, nowMs: number): void {
    this.prune(nowMs);
    this.remove(key);
    for (const { keysByName, nameOf, max } of this.groups) {
      const keys = keysByName.get(nameOf(session));
      while (keys && keys.size >= max) this.remove(keys.values().next().value!);
    }
    while (this.sessions.size >= this.max) this.remove(this.oldestOfLargestGrant());
    this.sessions.set(key, { session, order: ++this.nextOrder });
    for (const group of this.groups) group.add(key, session);
    for (const { heap, timeOf } of this.deadlines) heap.push(timeOf(session), key);
    this.compact();
  }

  /** The session, or null once it lapsed. Leaves a lapsed session in place. */
  peek(key: string, nowMs: number): S | null {
    const session = this.sessions.get(key)?.session;
    return session && !this.lapsed(session, nowMs) ? session : null;
  }

  /** The session, or null once it lapsed. Removes a lapsed session. */
  read(key: string, nowMs: number): S | null {
    const session = this.peek(key, nowMs);
    if (!session) this.remove(key);
    return session;
  }

  /** Makes a session the newest, after its caller recorded the use. */
  touch(key: string): void {
    const entry = this.sessions.get(key);
    if (!entry) return;
    entry.order = ++this.nextOrder;
    this.sessions.delete(key);
    this.sessions.set(key, entry);
    for (const group of this.groups) group.add(key, entry.session);
    this.idle?.heap.push(this.idle.timeOf(entry.session), key);
    this.compact();
  }

  /** Renews a session that still has the expected capability, lapsed or not, without making it newer. */
  replaceCapability(
    key: string,
    expectedCapabilityToken: string,
    capabilityToken: string,
    expiresAtMs: number,
  ): S | null {
    const session = this.sessions.get(key)?.session;
    if (session?.capabilityToken !== expectedCapabilityToken) return null;
    session.capabilityToken = capabilityToken;
    session.expiresAtMs = expiresAtMs;
    this.expiry.heap.push(expiresAtMs, key);
    this.compact();
    return session;
  }

  /** Removes a session that matches, lapsed or not. */
  deleteIf(key: string, matches: (session: S) => boolean): void {
    const session = this.sessions.get(key)?.session;
    if (session && matches(session)) this.remove(key);
  }

  deleteGrants(grantIds: readonly string[]): void {
    for (const grantId of grantIds) {
      for (const key of this.byGrant.keysByName.get(grantId) ?? []) this.remove(key);
    }
    this.compact();
  }

  private remove(key: string): void {
    const session = this.sessions.get(key)?.session;
    if (!session) return;
    this.sessions.delete(key);
    for (const group of this.groups) group.remove(key, session);
  }

  private lapsed(session: S, nowMs: number): boolean {
    return this.deadlines.some(({ timeOf, keptMs }) => nowMs - timeOf(session) > keptMs);
  }

  private prune(nowMs: number): void {
    for (const { heap, timeOf, keptMs } of this.deadlines) {
      for (let top = heap.peek(); top && nowMs - top.atMs > keptMs; top = heap.peek()) {
        heap.pop();
        // An entry from before a renewal or a use says nothing about the session now.
        const session = this.sessions.get(top.key)?.session;
        if (session && timeOf(session) === top.atMs) this.remove(top.key);
      }
    }
    this.compact();
  }

  private compact(): void {
    for (const { heap, timeOf } of this.deadlines) {
      if (heap.length <= Math.max(256, this.sessions.size * 2)) continue;
      heap.rebuild(
        [...this.sessions].map(([key, { session }]) => ({ atMs: timeOf(session), key })),
      );
    }
  }

  /** From the Grant with the most sessions. Between equals, the Grant whose oldest is older. */
  private oldestOfLargestGrant(): string {
    const grants = this.byGrant.keysByName;
    // Fast path when every Grant holds a single session: the oldest session of all.
    if (grants.size === this.sessions.size) return this.sessions.keys().next().value!;
    let largest = 0;
    let oldestOrder = Number.POSITIVE_INFINITY;
    let oldestKey = "";
    for (const keys of grants.values()) {
      if (keys.size < largest) continue;
      const key = keys.values().next().value!;
      const { order } = this.sessions.get(key)!;
      if (keys.size > largest || order < oldestOrder) {
        largest = keys.size;
        oldestOrder = order;
        oldestKey = key;
      }
    }
    return oldestKey;
  }
}

export function sessionKey(discriminator: string, token: string): string {
  return `${discriminator}:${createHash("sha256").update(token).digest("base64url")}`;
}

/** Browsers that opened a share link, by the link and the token in their cookie. */
export class ShareWebSessionStore {
  private readonly held: HeldSessions<ShareWebSession>;

  constructor(maxSessions: number) {
    if (!Number.isSafeInteger(maxSessions) || maxSessions <= 0) {
      throw new Error("maxSessions must be a positive integer");
    }
    this.held = new HeldSessions(maxSessions);
  }

  set(token: string, session: ShareWebSession, nowMs: number): void {
    this.held.set(sessionKey(session.discriminator, token), session, nowMs);
  }

  get(discriminator: string, token: string, nowMs: number): ShareWebSession | null {
    return this.held.read(sessionKey(discriminator, token), nowMs);
  }

  isCurrent(discriminator: string, token: string, capabilityToken: string, nowMs: number): boolean {
    return this.get(discriminator, token, nowMs)?.capabilityToken === capabilityToken;
  }

  replaceCapability(
    discriminator: string,
    token: string,
    expectedCapabilityToken: string,
    capabilityToken: string,
    expiresAtMs: number,
  ): ShareWebSession | null {
    return this.held.replaceCapability(
      sessionKey(discriminator, token),
      expectedCapabilityToken,
      capabilityToken,
      expiresAtMs,
    );
  }

  deleteIfCapability(discriminator: string, token: string, capabilityToken: string): void {
    this.held.deleteIf(
      sessionKey(discriminator, token),
      (session) => session.capabilityToken === capabilityToken,
    );
  }

  deleteGrants(grantIds: readonly string[]): void {
    this.held.deleteGrants(grantIds);
  }
}

function hashesMatch(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

/** Agents that connected with a share link, by session id. */
export class DirectMcpSessionStore {
  private readonly held = new HeldSessions<DirectMcpSession>(
    DEFAULT_MAX_SESSIONS,
    new KeyGroups((session) => session.clientIpHash, MAX_DIRECT_MCP_SESSIONS_PER_IP),
    new Deadline((session) => session.lastUsedAtMs, DIRECT_MCP_SESSION_IDLE_MS),
  );

  set(session: DirectMcpSession, nowMs: number): void {
    this.held.set(session.id, session, nowMs);
  }

  /** Counts as a use: the session becomes the newest and its idle time starts again. */
  get(id: string, secretHash: string, nowMs: number): DirectMcpSession | null {
    const session = this.held.read(id, nowMs);
    if (!session || !hashesMatch(session.secretHash, secretHash)) return null;
    session.lastUsedAtMs = nowMs;
    this.held.touch(id);
    return session;
  }

  isCurrent(id: string, secretHash: string, capabilityToken: string, nowMs: number): boolean {
    const session = this.held.peek(id, nowMs);
    return (
      !!session &&
      hashesMatch(session.secretHash, secretHash) &&
      session.capabilityToken === capabilityToken
    );
  }

  hasGrant(id: string, secretHash: string, grantId: string, nowMs: number): boolean {
    const session = this.held.peek(id, nowMs);
    return !!session && hashesMatch(session.secretHash, secretHash) && session.grantId === grantId;
  }

  replaceCapability(
    id: string,
    expectedCapabilityToken: string,
    capabilityToken: string,
    expiresAtMs: number,
  ): DirectMcpSession | null {
    return this.held.replaceCapability(id, expectedCapabilityToken, capabilityToken, expiresAtMs);
  }

  deleteIfCapability(id: string, capabilityToken: string): void {
    this.held.deleteIf(id, (session) => session.capabilityToken === capabilityToken);
  }

  deleteForSecret(id: string, secretHash: string): void {
    this.held.deleteIf(id, (session) => hashesMatch(session.secretHash, secretHash));
  }

  deleteGrants(grantIds: readonly string[]): void {
    this.held.deleteGrants(grantIds);
  }
}
