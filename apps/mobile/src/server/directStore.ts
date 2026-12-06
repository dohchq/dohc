import type { ServerProblemKind } from "@dohc/interface-words/account";
import {
  DIRECT_ACTIVITY_MAX_WAIT_MS,
  DIRECT_ATTACHMENT_FILENAME_HEADER,
  DIRECT_ATTACHMENT_MAX_BYTES,
  DIRECT_ATTACHMENT_REMOVED_BODY,
  DIRECT_ATTACHMENTS_MAX_PER_MESSAGE,
  DIRECT_FILENAME_MAX_CHARS,
  DIRECT_ROUTES,
  directAttachmentSummary,
  isDirectAttachmentFilename,
  isDirectAttachmentMimeType,
  isDirectId,
  parseDirectAttachment,
  parseDirectConversation,
  parseDirectConversationList,
  parseDirectMessagePage,
  parseDirectResolution,
  parseDirectSendResult,
  type DirectAttachment,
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
import { phoneWrites } from "./phoneWrites";
import { directCacheScope } from "./workspaceData";

export const DIRECT_PAGE_SIZE = 50;
const RETRY_MS = 1000;
const RETRY_MAX_MS = 30_000;
const QUICK_MS = 1000;
const LIST_VIEW_ID = "directConversations";
const msgViewId = (id: string) => `directMessages:${id}`;
const routeFor = (template: string, id: string) =>
  template.replace(":conversationId", encodeURIComponent(id));
const attachmentRoute = (template: string, conversationId: string, attachmentId: string) =>
  routeFor(template, conversationId).replace(":attachmentId", encodeURIComponent(attachmentId));
const stagedAttachmentRoute = (attachmentId: string) =>
  DIRECT_ROUTES.deleteStagedAttachment.replace(":attachmentId", encodeURIComponent(attachmentId));
const DIRECT_CONTROL_CHARS = /[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/** DM-safe filename sanitizer matching `@dohc/security-contract/direct-messages` (allows .md, .pdf, .txt, images, etc.). */
export function sanitizeDirectAttachmentFilename(rawName: string): string | null {
  const leaf = (rawName.split(/[\\/]/u).at(-1) ?? "").replace(DIRECT_CONTROL_CHARS, "").trim();
  const clipped = [...leaf].slice(0, DIRECT_FILENAME_MAX_CHARS).join("").trim();
  if (!clipped || clipped === "." || clipped === ".." || !isDirectAttachmentFilename(clipped))
    return null;
  return clipped;
}

/** Suppresses the relay's fallback summary text when attachment chips render it directly. */
export function directDisplayBody(message: Pick<DirectMessage, "body" | "attachments">): string {
  const attachments = message.attachments;
  if (
    attachments &&
    attachments.length > 0 &&
    message.body === directAttachmentSummary(attachments)
  )
    return "";
  return message.body;
}

/** Locally removes a deleted attachment from cached or displayed messages. */
export function removeDirectAttachment(
  messages: readonly DirectMessage[],
  attachmentId: string,
): DirectMessage[] {
  return messages.map((message) => {
    const prev = message.attachments;
    if (!prev || !prev.some((entry) => entry.attachmentId === attachmentId)) return message;
    const next = prev.filter((entry) => entry.attachmentId !== attachmentId);
    const wasFallback = message.body === "" || message.body === directAttachmentSummary(prev);
    const body = wasFallback
      ? next.length > 0
        ? directAttachmentSummary(next)
        : DIRECT_ATTACHMENT_REMOVED_BODY
      : message.body;
    const { attachments: _removed, ...rest } = message;
    return next.length > 0 ? { ...rest, body, attachments: next } : { ...rest, body };
  });
}

export interface DirectListState {
  readonly conversations: readonly DirectConversation[];
  readonly revision: number | null;
  readonly live: boolean;
  readonly fromCache: boolean;
  readonly problem: ServerProblemKind | null;
  readonly failures: number;
}

export const EMPTY_DIRECT: DirectListState = {
  conversations: [],
  revision: null,
  live: false,
  fromCache: false,
  problem: null,
  failures: 0,
};

export interface DirectMemberEntry {
  readonly workspaceId: string;
  readonly memberId: string;
  readonly name: string | null;
  readonly paletteSlot: number;
}

export interface DirectStore {
  state(): DirectListState;
  subscribe(listener: () => void): () => void;
  resume(): void;
  pause(): void;
  stop(): void;
  refresh(): Promise<void>;
  retry(): void;
  cachedMessages(conversationId: string): Promise<DirectMessagePage | null>;
  readMessages(
    conversationId: string,
    options?: { readonly before?: number; readonly limit?: number; readonly signal?: AbortSignal },
  ): Promise<DirectMessagePage>;
  recordSentMessage(conversationId: string, message: DirectMessage): void;
  messageIdFor(key: string, body: string, attachmentIds?: readonly string[]): string;
  sent(key: string, messageId: string): void;
  sendMessage(
    input: ({ readonly conversationId: string } | { readonly person: DirectMemberPick }) & {
      readonly messageId: string;
      readonly body: string;
      readonly attachmentIds?: readonly string[];
    },
  ): Promise<DirectSendResult>;
  uploadAttachment(
    input: { readonly filename: string; readonly mimeType?: string; readonly bytes: Uint8Array },
    signal?: AbortSignal,
  ): Promise<DirectAttachment>;
  deleteStagedAttachment(attachmentId: string, signal?: AbortSignal): Promise<void>;
  downloadAttachment(
    conversationId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  deleteAttachment(
    conversationId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<void>;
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

export function visibleDirectReadSeq(
  shown: readonly DirectMessage[],
  onScreen: ReadonlySet<string>,
  visible: boolean,
): number {
  if (!visible || onScreen.size === 0 || shown.length === 0) return 0;
  const through = directShownThrough(shown);
  let maxSeq = 0;
  for (const message of shown) {
    if (message.seq > through) break;
    if (onScreen.has(message.messageId) && message.seq > maxSeq) maxSeq = message.seq;
  }
  return maxSeq;
}

/** True when an open conversation should fetch its newest page from the relay. */
export function shouldReloadDirectHistory(input: {
  readonly activeId: string | null;
  readonly directLive: boolean;
  readonly needsReload: boolean;
  readonly historyProblem?: ServerProblemKind | null;
  readonly lastSeq: number;
  readonly shownThrough: number | null;
  readonly endSeq: number;
  readonly listRevision?: number | null;
  readonly loadedRevision?: number | null;
}): boolean {
  if (!input.activeId || !input.directLive) return false;
  if (input.needsReload) return true;
  if (input.historyProblem) return false;
  if (
    input.listRevision != null &&
    input.loadedRevision != null &&
    input.listRevision !== input.loadedRevision
  )
    return true;
  return input.shownThrough !== null && Math.max(input.lastSeq, input.endSeq) > input.shownThrough;
}

export function createDirectStore(options: {
  readonly signIn: Pick<SignIn, "client" | "isCurrent" | "origin" | "userId">;
  readonly cache?: CacheRows;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly activityWaitMs?: number;
  readonly writes?: boolean;
}): DirectStore {
  const { signIn, cache } = options;
  const now = options.now ?? Date.now;
  const wait = options.sleep ?? sleep;
  const waitMs = options.activityWaitMs ?? DIRECT_ACTIVITY_MAX_WAIT_MS;
  const canWrite = options.writes ?? phoneWrites;
  const scope = directCacheScope(signIn);
  const listeners = new Set<() => void>();
  const everything = new AbortController();

  let state: DirectListState = EMPTY_DIRECT;
  let revision: number | null = null;
  let stopped = false;
  let restored = false;
  let loop: AbortController | null = null;
  let reading: Promise<void> | null = null;
  let again = false;
  let reportNextFailure = true;

  const readSent = new Map<string, number>();
  const readRetry = new Map<string, { seq: number; failures: number; after: number }>();
  const historyGen = new Map<string, number>();
  const cachedTail = new Map<
    string,
    { readonly messages: readonly DirectMessage[]; readonly more: boolean }
  >();
  const ackedSends = new Map<string, DirectMessage[]>();
  const unsent = new Map<
    string,
    {
      readonly messageId: string;
      readonly body: string;
      readonly attachmentIds: readonly string[];
    }
  >();
  const dirty = new Map<string, SavedView>();

  const alive = () => !stopped && signIn.isCurrent();
  const ended = (e: unknown) =>
    e instanceof ServerError && (e.problem === "cancelled" || e.problem === "signed-out");
  const backoff = (n: number) => Math.min(RETRY_MS * 2 ** (n - 1), RETRY_MAX_MS);
  const pauseFor = (ms: number, signal: AbortSignal) =>
    wait(ms, signal).then(
      () => true,
      () => false,
    );
  const bumpHistoryGen = (id: string) => {
    const next = (historyGen.get(id) ?? 0) + 1;
    historyGen.set(id, next);
    return next;
  };

  const set = (next: DirectListState) => {
    if (!alive()) return;
    state = next;
    for (const listener of [...listeners]) listener();
  };

  const markFailed = (error: unknown) => {
    const problem = shownProblem(error);
    if (problem === null) return;
    revision = null;
    const failures =
      reportNextFailure || state.problem !== problem ? state.failures + 1 : state.failures;
    reportNextFailure = false;
    set({ ...state, live: false, problem, failures });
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
          const reconnected = !state.live;
          revision = result.revision;
          reportNextFailure = true;
          if (reconnected) readRetry.clear();
          set({
            conversations: withReadMarks(result.conversations),
            revision: result.revision,
            live: true,
            fromCache: false,
            problem: null,
            failures: state.failures,
          });
          queueCache({ id: LIST_VIEW_ID, value: result.conversations, cursor: null, stale: false });
        } catch (error) {
          if (!alive() || ended(error)) return;
          markFailed(error);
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
          if (!(await pauseFor(backoff(failures), signal))) return;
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
        if (quick > 0 && !(await pauseFor(backoff(quick), signal))) return;
      } catch (error) {
        if (signal.aborted || !alive() || ended(error)) return;
        markFailed(error);
        failures += 1;
        if (!(await pauseFor(backoff(failures), signal))) return;
      }
    }
  }

  const startLoop = () => {
    if (loop !== null || !alive()) return;
    const own = new AbortController();
    loop = own;
    void followActivity(own.signal).finally(() => {
      if (loop === own) loop = null;
    });
  };

  const writeMessages = (
    conversationId: string,
    page: { readonly messages: readonly DirectMessage[]; readonly more: boolean },
  ) => {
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

  async function call<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    parse: (body: unknown) => T | null,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!alive()) throw new ServerError("cancelled");
    const result = await signIn.client.send(method, path, parse, body, {
      signal: signal ?? everything.signal,
    });
    if (!alive()) throw new ServerError("cancelled");
    return result;
  }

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
              });
          })
          .catch(() => undefined);
      }
      if (revision !== null) void fetchList();
      startLoop();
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
    refresh() {
      reportNextFailure = true;
      return fetchList();
    },
    retry() {
      if (!alive()) return;
      reportNextFailure = true;
      readRetry.clear();
      revision = null;
      loop?.abort();
      loop = null;
      startLoop();
    },
    async cachedMessages(conversationId) {
      if (!alive()) return null;
      const inMemory = cachedTail.get(conversationId);
      if (inMemory) {
        return { conversationId, messages: [...inMemory.messages], more: inMemory.more };
      }
      if (!cache) {
        const extra = ackedSends.get(conversationId);
        return extra?.length ? { conversationId, messages: [...extra], more: false } : null;
      }
      const row = await cache.readView(scope, msgViewId(conversationId));
      if (!alive()) return null;
      const liveMemory = cachedTail.get(conversationId);
      if (liveMemory) {
        return { conversationId, messages: [...liveMemory.messages], more: liveMemory.more };
      }
      const parsed = row ? parseDirectMessagePage(row.value) : null;
      if (parsed) {
        const extra = ackedSends.get(conversationId);
        const messages = extra?.length
          ? mergeDirectPage(parsed.messages, { messages: extra }, false)
          : parsed.messages;
        cachedTail.set(conversationId, { messages, more: parsed.more });
        return { conversationId, messages, more: parsed.more };
      }
      const extra = ackedSends.get(conversationId);
      if (extra?.length) {
        return { conversationId, messages: [...extra], more: false };
      }
      return null;
    },
    async readMessages(conversationId, pageOptions = {}) {
      if (!alive()) throw new ServerError("cancelled");
      const newest = pageOptions.before === undefined;
      const gen = newest ? bumpHistoryGen(conversationId) : 0;
      const params = new URLSearchParams({ limit: String(pageOptions.limit ?? DIRECT_PAGE_SIZE) });
      if (pageOptions.before !== undefined) params.set("before", String(pageOptions.before));
      let page: DirectMessagePage;
      try {
        page = await signIn.client.send(
          "GET",
          `${routeFor(DIRECT_ROUTES.messages, conversationId)}?${params.toString()}`,
          parseDirectMessagePage,
          undefined,
          { signal: pageOptions.signal ?? everything.signal },
        );
      } catch (error) {
        if (alive() && shownProblem(error) === "offline") markFailed(error);
        throw error;
      }
      if (!alive()) throw new ServerError("cancelled");
      if (newest && historyGen.get(conversationId) === gen) {
        const lastServerSeq = page.messages.at(-1)?.seq ?? 0;
        const pending = (ackedSends.get(conversationId) ?? []).filter((m) => m.seq > lastServerSeq);
        if (pending.length > 0) ackedSends.set(conversationId, pending);
        else ackedSends.delete(conversationId);
        const merged = {
          messages: pending.length
            ? mergeDirectPage(page.messages, { messages: pending }, false)
            : page.messages,
          more: page.more,
        };
        cachedTail.set(conversationId, merged);
        writeMessages(conversationId, merged);
      }
      return page;
    },
    recordSentMessage(conversationId, message) {
      if (!alive()) return;
      const list = ackedSends.get(conversationId) ?? [];
      if (!list.some((m) => m.seq === message.seq)) {
        list.push(message);
        ackedSends.set(conversationId, list);
      }
      const existing = cachedTail.get(conversationId);
      if (existing) {
        const next = {
          messages: mergeDirectPage(existing.messages, { messages: [message] }, false),
          more: existing.more,
        };
        cachedTail.set(conversationId, next);
        writeMessages(conversationId, next);
        return;
      }
      if (!cache) return;
      void cache
        .readView(scope, msgViewId(conversationId))
        .then((row) => {
          if (!alive() || cachedTail.has(conversationId)) return;
          const parsed = row ? parseDirectMessagePage(row.value) : null;
          const pending = ackedSends.get(conversationId) ?? [message];
          const next = {
            messages: mergeDirectPage(parsed?.messages ?? [], { messages: pending }, false),
            more: parsed?.more ?? false,
          };
          cachedTail.set(conversationId, next);
          writeMessages(conversationId, next);
        })
        .catch(() => undefined);
    },
    messageIdFor(key, body, attachmentIds = []) {
      const existing = unsent.get(key);
      if (
        existing &&
        existing.body === body &&
        existing.attachmentIds.length === attachmentIds.length &&
        existing.attachmentIds.every((id, index) => id === attachmentIds[index])
      )
        return existing.messageId;
      const messageId = crypto.randomUUID().replaceAll("-", "");
      unsent.set(key, { messageId, body, attachmentIds: [...attachmentIds] });
      return messageId;
    },
    sent(key, messageId) {
      if (unsent.get(key)?.messageId === messageId) unsent.delete(key);
    },
    async sendMessage(input) {
      if (!canWrite) throw new ServerError("refused");
      const attached = Boolean(input.attachmentIds && input.attachmentIds.length > 0);
      if (attached) {
        if (
          input.attachmentIds!.length > DIRECT_ATTACHMENTS_MAX_PER_MESSAGE ||
          !input.attachmentIds!.every(isDirectId) ||
          new Set(input.attachmentIds).size !== input.attachmentIds!.length
        )
          throw new ServerError("refused");
      }
      const route = attached ? DIRECT_ROUTES.sendAttached : DIRECT_ROUTES.send;
      const payload = {
        ...("conversationId" in input
          ? { conversationId: input.conversationId }
          : { person: input.person }),
        messageId: input.messageId,
        body: input.body,
        ...(attached ? { attachmentIds: input.attachmentIds } : {}),
      };
      const result = await call("POST", route, parseDirectSendResult, payload);
      void fetchList();
      return result;
    },
    async uploadAttachment(input, signal) {
      if (!canWrite) throw new ServerError("refused");
      if (!alive()) throw new ServerError("cancelled");
      if (
        !isDirectAttachmentFilename(input.filename) ||
        input.bytes.byteLength < 1 ||
        input.bytes.byteLength > DIRECT_ATTACHMENT_MAX_BYTES
      )
        throw new ServerError("refused");
      if (!signIn.client.upload) throw new ServerError("refused");
      const rawMime = input.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      const mimeType = isDirectAttachmentMimeType(rawMime) ? rawMime : "application/octet-stream";
      const uploaded = await signIn.client.upload(
        DIRECT_ROUTES.uploadAttachment,
        parseDirectAttachment,
        input.bytes,
        {
          [DIRECT_ATTACHMENT_FILENAME_HEADER]: encodeURIComponent(input.filename),
          "content-type": mimeType,
        },
        { signal: signal ?? everything.signal, timeoutMs: 60_000 },
      );
      if (!alive()) throw new ServerError("cancelled");
      return uploaded;
    },
    async deleteStagedAttachment(attachmentId, signal) {
      if (!canWrite) throw new ServerError("refused");
      await call("DELETE", stagedAttachmentRoute(attachmentId), parseOk, undefined, signal);
    },
    async downloadAttachment(conversationId, attachmentId, signal) {
      if (!alive()) throw new ServerError("cancelled");
      const bytes = await signIn.client.bytes(
        "GET",
        attachmentRoute(DIRECT_ROUTES.downloadAttachment, conversationId, attachmentId),
        undefined,
        {
          signal: signal ?? everything.signal,
          timeoutMs: 60_000,
          maxBytes: DIRECT_ATTACHMENT_MAX_BYTES,
        },
      );
      if (!alive()) throw new ServerError("cancelled");
      return bytes;
    },
    async deleteAttachment(conversationId, attachmentId, signal) {
      if (!canWrite) throw new ServerError("refused");
      await call(
        "DELETE",
        attachmentRoute(DIRECT_ROUTES.deleteAttachment, conversationId, attachmentId),
        parseOk,
        undefined,
        signal,
      );
      const existing = cachedTail.get(conversationId);
      if (existing) {
        const next = {
          messages: removeDirectAttachment(existing.messages, attachmentId),
          more: existing.more,
        };
        cachedTail.set(conversationId, next);
        writeMessages(conversationId, next);
      }
      void fetchList();
    },
    markRead(conversationId, seq) {
      if (!alive() || !state.live || (readSent.get(conversationId) ?? -1) >= seq) return;
      const blocked = readRetry.get(conversationId);
      if (blocked && seq <= blocked.seq && now() < blocked.after) return;
      readSent.set(conversationId, seq);
      patch(conversationId, (c) => (c.unread === 0 || c.last.seq > seq ? c : { ...c, unread: 0 }));
      void call("POST", routeFor(DIRECT_ROUTES.read, conversationId), parseOk, { seq }).then(
        () => {
          if (readRetry.get(conversationId)?.seq === seq) readRetry.delete(conversationId);
        },
        () => {
          if (!alive()) return;
          const prev = readRetry.get(conversationId);
          const failures = prev && prev.seq === seq ? prev.failures + 1 : 1;
          readRetry.set(conversationId, {
            seq,
            failures,
            after: now() + backoff(failures),
          });
          if (readSent.get(conversationId) === seq) readSent.delete(conversationId);
          void fetchList();
        },
      );
    },
    async setBlocked(conversationId, blocked) {
      if (!canWrite) throw new ServerError("refused");
      await call("POST", routeFor(DIRECT_ROUTES.block, conversationId), parseOk, { blocked });
      patch(conversationId, (c) => ({ ...c, person: { ...c.person, blocked } }));
      void fetchList();
    },
    resolvePerson: (pick, signal) =>
      call("POST", DIRECT_ROUTES.resolve, parseDirectResolution, { person: pick }, signal),
    listWorkspaceMembers: (workspaceId, signal) =>
      call(
        "GET",
        `/sync/${encodeURIComponent(workspaceId)}/members`,
        (body) => parseMembers(workspaceId, body),
        undefined,
        signal,
      ),
  };
}
