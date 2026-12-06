import type { ServerProblemKind } from "@dohc/interface-words/account";
import {
  DIRECT_ACTIVITY_MAX_WAIT_MS,
  DIRECT_ROUTES,
  parseDirectConversation,
  parseDirectConversationList,
  parseDirectMessagePage,
  parseDirectResolution,
  parseDirectSendResult,
  type DirectConversation,
  type DirectMemberPick,
  type DirectMessage,
  type DirectMessagePage,
  type DirectPerson,
  type DirectResolution,
  type DirectSendResult,
} from "@dohc/security-contract/direct-messages";
import { isPaletteSlot } from "@dohc/security-contract/workspace-members";
import type { SignIn } from "./account";
import { isFields } from "./api";
import type { CacheRows, SavedView } from "./cacheRows";
import { ServerError, shownProblem } from "./client";
import { sleep } from "./deviceFlow";
import { directCacheScope } from "./workspaceData";

export const DIRECT_PAGE_SIZE = 50;
const RETRY_MS = 1000;
const RETRY_MAX_MS = 30_000;
const QUICK_MS = 1000;
const LIST_VIEW_ID = "directConversations";
const msgViewId = (id: string) => `directMessages:${id}`;
const routeFor = (template: string, id: string) =>
  template.replace(":conversationId", encodeURIComponent(id));

export interface DirectListState {
  readonly conversations: readonly DirectConversation[];
  readonly live: boolean;
  readonly fromCache: boolean;
  readonly loading: boolean;
  readonly problem: ServerProblemKind | null;
  readonly failures: number;
}

export const EMPTY_DIRECT: DirectListState = {
  conversations: [],
  live: false,
  fromCache: false,
  loading: false,
  problem: null,
  failures: 0,
};

export interface DirectMemberEntry {
  readonly workspaceId: string;
  readonly memberId: string;
  readonly name: string | null;
  readonly paletteSlot: number;
  readonly role: "owner" | "admin" | "member";
}

export interface DirectStore {
  state(): DirectListState;
  subscribe(listener: () => void): () => void;
  resume(): void;
  pause(): void;
  stop(): void;
  refresh(): Promise<void>;
  cachedMessages(conversationId: string): Promise<DirectMessagePage | null>;
  readMessages(
    conversationId: string,
    options?: { readonly before?: number; readonly limit?: number; readonly signal?: AbortSignal },
  ): Promise<DirectMessagePage>;
  cacheMessages(
    conversationId: string,
    page: { readonly messages: readonly DirectMessage[]; readonly more: boolean },
  ): void;
  messageIdFor(key: string, body: string): string;
  sent(key: string, messageId: string): void;
  sendMessage(
    input: ({ readonly conversationId: string } | { readonly person: DirectMemberPick }) & {
      readonly messageId: string;
      readonly body: string;
    },
  ): Promise<DirectSendResult>;
  markRead(conversationId: string, seq: number): void;
  setBlocked(conversationId: string, blocked: boolean): Promise<void>;
  resolvePerson(pick: DirectMemberPick, signal?: AbortSignal): Promise<DirectResolution>;
  listWorkspaceMembers(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<readonly DirectMemberEntry[]>;
}

const parseOk = (v: unknown): true | null => (isFields(v) && v.ok === true ? true : null);
const parseRev = (v: unknown): number | null =>
  isFields(v) && Number.isSafeInteger(v.revision) && (v.revision as number) >= 0
    ? (v.revision as number)
    : null;

function parseCachedList(value: unknown): DirectConversation[] | null {
  if (!Array.isArray(value)) return null;
  const rows: DirectConversation[] = [];
  for (const entry of value) {
    const one = parseDirectConversation(entry);
    if (!one) return null;
    rows.push(one);
  }
  return rows;
}

function parseMembers(workspaceId: string, value: unknown): readonly DirectMemberEntry[] | null {
  if (!isFields(value) || !isFields(value.viewer) || typeof value.viewer.memberId !== "string")
    return null;
  if (!Array.isArray(value.people)) return null;
  const selfId = value.viewer.memberId;
  const out: DirectMemberEntry[] = [];
  for (const entry of value.people) {
    if (
      !isFields(entry) ||
      typeof entry.memberId !== "string" ||
      (entry.role !== "owner" && entry.role !== "admin" && entry.role !== "member") ||
      typeof entry.state !== "string" ||
      (entry.name !== null && typeof entry.name !== "string") ||
      !isPaletteSlot(entry.paletteSlot)
    )
      return null;
    if (entry.state === "active" && entry.memberId !== selfId) {
      out.push({
        workspaceId,
        memberId: entry.memberId,
        name: entry.name,
        paletteSlot: entry.paletteSlot,
        role: entry.role,
      });
    }
  }
  return out;
}

export const directPersonName = (person: Pick<DirectPerson, "name">): string =>
  person.name ?? "Someone";

export const directInitials = (name: string): string =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => [...word][0]?.toUpperCase() ?? "")
    .join("");

export function directShownThrough(shown: readonly DirectMessage[]): number {
  let through = shown[0]?.seq ?? 0;
  for (const message of shown.slice(1)) {
    if (message.seq !== through + 1) break;
    through = message.seq;
  }
  return through;
}

export function mergeDirectPage(
  shown: readonly DirectMessage[],
  page: { readonly messages: readonly DirectMessage[] },
  newest: boolean,
): DirectMessage[] {
  if (page.messages.length === 0) return [...shown];
  if (newest && shown.length > 0 && page.messages[0]!.seq > directShownThrough(shown) + 1)
    return [...page.messages];
  const bySeq = new Map(shown.map((m) => [m.seq, m]));
  for (const m of page.messages) bySeq.set(m.seq, m);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

export function createDirectStore(options: {
  readonly signIn: Pick<SignIn, "client" | "isCurrent" | "origin" | "userId">;
  readonly cache?: CacheRows;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly activityWaitMs?: number;
}): DirectStore {
  const { signIn, cache } = options;
  const now = options.now ?? Date.now;
  const wait = options.sleep ?? sleep;
  const waitMs = options.activityWaitMs ?? DIRECT_ACTIVITY_MAX_WAIT_MS;
  const scope = directCacheScope(signIn);
  const listeners = new Set<() => void>();
  const everything = new AbortController();

  let state: DirectListState = { ...EMPTY_DIRECT, loading: true };
  let revision: number | null = null;
  let stopped = false;
  let restored = false;
  let loop: AbortController | null = null;
  let reading: Promise<void> | null = null;
  let again = false;

  const readSent = new Map<string, number>();
  const unsent = new Map<string, { readonly messageId: string; readonly body: string }>();
  const dirty = new Map<string, SavedView>();

  const alive = () => !stopped && signIn.isCurrent();
  const ended = (e: unknown) =>
    e instanceof ServerError && (e.problem === "cancelled" || e.problem === "signed-out");
  const backoff = (n: number) => Math.min(RETRY_MS * 2 ** (n - 1), RETRY_MAX_MS);

  const set = (next: DirectListState) => {
    if (!alive()) return;
    state = next;
    for (const listener of [...listeners]) listener();
  };

  const queueCache = (view: SavedView) => {
    if (!cache || !alive()) return;
    dirty.set(view.id, view);
    cache.write(scope, () => {
      if (!alive()) {
        dirty.clear();
        return { views: [] };
      }
      const views = [...dirty.values()];
      dirty.clear();
      return { views };
    });
  };

  const withReadMarks = (rows: readonly DirectConversation[]) =>
    rows.map((c) =>
      (readSent.get(c.conversationId) ?? -1) >= c.last.seq ? { ...c, unread: 0 } : c,
    );

  const patch = (id: string, fn: (c: DirectConversation) => DirectConversation) =>
    set({
      ...state,
      conversations: state.conversations.map((c) => (c.conversationId === id ? fn(c) : c)),
    });

  async function fetchList(signal?: AbortSignal): Promise<void> {
    if (!alive()) return;
    if (reading) {
      again = true;
      return reading;
    }
    const run = (async () => {
      do {
        again = false;
        try {
          const result = await signIn.client.send(
            "GET",
            DIRECT_ROUTES.conversations,
            parseDirectConversationList,
            undefined,
            { signal: signal ?? everything.signal },
          );
          if (!alive()) return;
          revision = result.revision;
          set({
            conversations: withReadMarks(result.conversations),
            live: true,
            fromCache: false,
            loading: false,
            problem: null,
            failures: state.failures,
          });
          queueCache({
            id: LIST_VIEW_ID,
            value: result.conversations,
            cursor: String(result.revision),
            stale: false,
          });
        } catch (error) {
          if (!alive() || ended(error)) return;
          const problem = shownProblem(error);
          if (problem !== null)
            set({ ...state, loading: false, problem, failures: state.failures + 1 });
        }
      } while (again && alive());
    })();
    reading = run;
    try {
      await run;
    } finally {
      if (reading === run) reading = null;
    }
  }

  async function followActivity(signal: AbortSignal) {
    let failures = 0;
    let quick = 0;
    while (!signal.aborted && alive()) {
      if (revision === null) {
        await fetchList(signal);
        if (signal.aborted || !alive()) return;
        if (revision === null) {
          failures += 1;
          if (
            !(await wait(backoff(failures), signal).then(
              () => true,
              () => false,
            ))
          )
            return;
          continue;
        }
        failures = 0;
      }
      const since = revision;
      const asked = now();
      try {
        const next = await signIn.client.send(
          "GET",
          `${DIRECT_ROUTES.activity}?since=${since}&waitMs=${waitMs}`,
          parseRev,
          undefined,
          { signal, held: true, timeoutMs: waitMs + 10_000 },
        );
        if (signal.aborted || !alive()) return;
        failures = 0;
        if (next > since) {
          quick = 0;
          await fetchList(signal);
          continue;
        }
        quick = now() - asked < QUICK_MS ? quick + 1 : 0;
        if (
          quick > 0 &&
          !(await wait(backoff(quick), signal).then(
            () => true,
            () => false,
          ))
        )
          return;
      } catch (error) {
        if (signal.aborted || !alive() || ended(error)) return;
        failures += 1;
        if (
          !(await wait(backoff(failures), signal).then(
            () => true,
            () => false,
          ))
        )
          return;
      }
    }
  }

  const cacheMessages: DirectStore["cacheMessages"] = (conversationId, page) => {
    if (!alive()) return;
    const tail = page.messages.slice(-DIRECT_PAGE_SIZE);
    queueCache({
      id: msgViewId(conversationId),
      value: {
        conversationId,
        messages: tail,
        more: page.more || page.messages.length > tail.length,
      } satisfies DirectMessagePage,
      cursor: null,
      stale: false,
    });
  };

  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    resume() {
      if (!alive()) return;
      if (!restored && cache) {
        restored = true;
        void cache
          .readListings(scope)
          .then(({ views }) => {
            if (!alive() || state.live) return;
            const parsed = parseCachedList(views.find((v) => v.id === LIST_VIEW_ID)?.value);
            if (parsed)
              set({
                ...state,
                conversations: withReadMarks(parsed),
                fromCache: true,
                loading: false,
              });
          })
          .catch(() => undefined);
      }
      if (revision !== null) void fetchList();
      if (loop === null) {
        const own = new AbortController();
        loop = own;
        void followActivity(own.signal).finally(() => {
          if (loop === own) loop = null;
        });
      }
    },
    pause() {
      loop?.abort();
      loop = null;
    },
    stop() {
      stopped = true;
      loop?.abort();
      loop = null;
      everything.abort();
      dirty.clear();
    },
    refresh: () => fetchList(),
    async cachedMessages(conversationId) {
      if (!cache || !alive()) return null;
      const row = await cache.readView(scope, msgViewId(conversationId));
      return alive() && row ? parseDirectMessagePage(row.value) : null;
    },
    async readMessages(conversationId, pageOptions = {}) {
      if (!alive()) throw new ServerError("cancelled");
      const params = new URLSearchParams({ limit: String(pageOptions.limit ?? DIRECT_PAGE_SIZE) });
      if (pageOptions.before !== undefined) params.set("before", String(pageOptions.before));
      const page = await signIn.client.send(
        "GET",
        `${routeFor(DIRECT_ROUTES.messages, conversationId)}?${params.toString()}`,
        parseDirectMessagePage,
        undefined,
        { signal: pageOptions.signal ?? everything.signal },
      );
      if (!alive()) throw new ServerError("cancelled");
      if (pageOptions.before === undefined) cacheMessages(conversationId, page);
      return page;
    },
    cacheMessages,
    messageIdFor(key, body) {
      const existing = unsent.get(key);
      if (existing && existing.body === body) return existing.messageId;
      const messageId = crypto.randomUUID().replaceAll("-", "");
      unsent.set(key, { messageId, body });
      return messageId;
    },
    sent(key, messageId) {
      if (unsent.get(key)?.messageId === messageId) unsent.delete(key);
    },
    async sendMessage(input) {
      if (!alive()) throw new ServerError("cancelled");
      const result = await signIn.client.send(
        "POST",
        DIRECT_ROUTES.send,
        parseDirectSendResult,
        "conversationId" in input
          ? { conversationId: input.conversationId, messageId: input.messageId, body: input.body }
          : { person: input.person, messageId: input.messageId, body: input.body },
        { signal: everything.signal },
      );
      if (!alive()) throw new ServerError("cancelled");
      void fetchList();
      return result;
    },
    markRead(conversationId, seq) {
      if (!alive() || !state.live || (readSent.get(conversationId) ?? -1) >= seq) return;
      readSent.set(conversationId, seq);
      patch(conversationId, (c) => (c.unread === 0 || c.last.seq > seq ? c : { ...c, unread: 0 }));
      void signIn.client
        .send(
          "POST",
          routeFor(DIRECT_ROUTES.read, conversationId),
          parseOk,
          { seq },
          { signal: everything.signal },
        )
        .catch(() => {
          if (!alive()) return;
          if (readSent.get(conversationId) === seq) readSent.delete(conversationId);
          void fetchList();
        });
    },
    async setBlocked(conversationId, blocked) {
      if (!alive()) throw new ServerError("cancelled");
      await signIn.client.send(
        "POST",
        routeFor(DIRECT_ROUTES.block, conversationId),
        parseOk,
        { blocked },
        { signal: everything.signal },
      );
      if (!alive()) throw new ServerError("cancelled");
      patch(conversationId, (c) => ({ ...c, person: { ...c.person, blocked } }));
      void fetchList();
    },
    async resolvePerson(pick, signal) {
      if (!alive()) throw new ServerError("cancelled");
      const res = await signIn.client.send(
        "POST",
        DIRECT_ROUTES.resolve,
        parseDirectResolution,
        { person: pick },
        { signal: signal ?? everything.signal },
      );
      if (!alive()) throw new ServerError("cancelled");
      return res;
    },
    async listWorkspaceMembers(workspaceId, signal) {
      if (!alive()) throw new ServerError("cancelled");
      const entries = await signIn.client.send(
        "GET",
        `/sync/${encodeURIComponent(workspaceId)}/members`,
        (body) => parseMembers(workspaceId, body),
        undefined,
        { signal: signal ?? everything.signal },
      );
      if (!alive()) throw new ServerError("cancelled");
      return entries;
    },
  };
}
