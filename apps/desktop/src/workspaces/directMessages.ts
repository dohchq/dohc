import {
  DIRECT_ACTIVITY_MAX_WAIT_MS,
  DIRECT_ATTACHMENT_FILENAME_HEADER,
  DIRECT_ATTACHMENT_MAX_BYTES,
  DIRECT_ATTACHMENTS_MAX_PER_MESSAGE,
  DIRECT_MESSAGE_BODY_MAX_BYTES,
  DIRECT_ROUTES,
  isDirectAttachmentFilename,
  isDirectAttachmentMimeType,
  isDirectId,
  isSafeRasterImage,
  parseDirectAttachment,
  parseDirectConversationList,
  parseDirectMessagePage,
  parseDirectResolution,
  parseDirectSendResult,
  type DirectAttachment,
  type DirectConversation,
  type DirectMemberPick,
  type DirectMessagePage,
  type DirectResolution,
  type DirectSendResult,
} from "@dohc/security-contract/direct-messages";
import { createHash } from "node:crypto";
import { lstat, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { extractChatFileReferences } from "@dohc/workspace-contracts/chat-mentions";
import { atomicReplaceFile } from "../atomicReplaceFile";
import { DIRECT_FINAL, DIRECT_RETRY, DIRECT_SIGNED_OUT } from "../ipc/errorWords";
import {
  DIRECT_CACHE_MAX_MESSAGES_PER_CONVERSATION,
  type DirectCacheStore,
} from "./directCacheStore";

// Direct messages for the signed-in account. The relay holds each
// conversation; a bounded local cache keeps the recent list and latest page
// readable while signed in offline, and wipes on sign-out or account switch.
//
// One loop follows the account's direct activity while anyone listens. Each
// move reads the list once, which the windows and the account's Notices share.

export interface DirectAccount {
  relayUrl?: string;
  userId: string;
}

export type DirectFailure = "signed-out" | "unreachable" | "refused";

/** A member picked in a workspace, and the account main checked that workspace against. */
export interface DirectPick {
  person: DirectMemberPick;
  admitted: DirectAccount;
  /** Throws once the window no longer shows that workspace. Checked again just before the request leaves. */
  assertCurrent(): void;
}

export class DirectMessageError extends Error {
  /** Whether trying again can help. It crosses IPC as the error's code, so a notice offers Try again only then. */
  readonly wireCode: typeof DIRECT_FINAL | typeof DIRECT_RETRY | typeof DIRECT_SIGNED_OUT;
  constructor(
    readonly failure: DirectFailure,
    message: string,
    readonly status: number | null = null,
    readonly code: string | null = null,
    retry = failure === "unreachable",
  ) {
    super(message);
    this.name = "DirectMessageError";
    this.wireCode =
      failure === "signed-out" ? DIRECT_SIGNED_OUT : retry ? DIRECT_RETRY : DIRECT_FINAL;
  }
}

/**
 * Who a window's conversation call is for: the account its list named. `scope` stands for that account's server
 * and user, so main refuses the call once another account, or the same user on another server, signs in.
 */
export interface DirectViewer {
  viewerId: string;
  scope: string;
}

/** The list as the server last gave it, for one account. */
export interface DirectListed extends DirectViewer {
  conversations: DirectConversation[];
  revision?: number;
  offline?: boolean;
}

export type DirectHistoryPage = DirectMessagePage & { offline?: boolean };

interface Dependencies<Credentials extends DirectAccount> {
  /** The signed-in account, or null. */
  credentials(): Promise<Credentials | null>;
  /** Monotonic session generation from the credential store; fences same-account sign-out/re-sign-in races. */
  sessionGeneration?: () => number;
  /** Optional bounded local cache for offline reads while signed in. */
  cache?: DirectCacheStore;
  /** One relay request with the account's bearer. Rejects when the server is unreachable. */
  relayResponse(credentials: Credentials, path: string, init: RequestInit): Promise<Response>;
  /** The account's direct conversations changed on the server, or the server stopped answering. */
  changed(): void;
  /** The list the Notices come from changed. */
  listedChanged(): void;
  /** How long to wait after a failed follow, or after the server answered early with nothing new, in ms. */
  retryMs?: number;
}

const UNREACHABLE = "dohc could not reach your server. Check your connection.";
const SIGNED_OUT = "Sign in to your server to send direct messages.";
// A window read the account, then the account changed before its call arrived.
const OTHER_ACCOUNT =
  "You signed in as someone else. Open Chats again to see their direct messages.";

const accountKey = (account: DirectAccount) => `${account.relayUrl}\n${account.userId}`;
/** The scope a window passes back with each call for `account`. Opaque to the window. */
export const directScope = (account: DirectAccount) =>
  createHash("sha256").update(accountKey(account)).digest("hex");
const conversationPath = (route: string, conversationId: string) =>
  route.replace(":conversationId", encodeURIComponent(conversationId));
const attachmentPath = (route: string, conversationId: string, attachmentId: string) =>
  conversationPath(route, conversationId).replace(
    ":attachmentId",
    encodeURIComponent(attachmentId),
  );
const stagedAttachmentPath = (attachmentId: string) =>
  DIRECT_ROUTES.deleteStagedAttachment.replace(":attachmentId", encodeURIComponent(attachmentId));

function refusal(status: number, code: string | null, message: string | null): DirectMessageError {
  if (code === "direct_blocked")
    return new DirectMessageError("refused", "You can't message this person.", status, code);
  if (code === "direct_limit_reached")
    return new DirectMessageError(
      "refused",
      "Your account has stored as many direct messages as your server keeps. Ask whoever runs it for more room.",
      status,
      code,
    );
  if (code === "direct_staged_limit_reached" || code === "direct_attachment_limit_reached")
    return new DirectMessageError(
      "refused",
      message ?? "Direct message attachment limit reached.",
      status,
      code,
    );
  if (status === 413 || code === "payload_too_large")
    return new DirectMessageError(
      "refused",
      message ?? `Attachment exceeds the ${DIRECT_ATTACHMENT_MAX_BYTES} byte limit.`,
      status,
      code,
    );
  if (status === 404)
    return new DirectMessageError(
      "refused",
      "dohc could not find this conversation or person. They may have left the workspace.",
      status,
      code,
    );
  if (status === 429)
    return new DirectMessageError(
      "refused",
      "You have sent a lot of messages. Wait a minute, then try again.",
      status,
      code,
      true,
    );
  return new DirectMessageError(
    "refused",
    message ?? `Your server refused the request (${status}).`,
    status,
    code,
    true,
  );
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const rawLength = response.headers.get("content-length")?.trim();
  if (rawLength && /^\d{1,15}$/u.test(rawLength) && Number(rawLength) > maxBytes)
    throw refusal(413, "payload_too_large", null);
  if (!response.body)
    throw new DirectMessageError(
      "refused",
      "Your server sent an empty attachment response.",
      null,
      null,
      true,
    );
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (next.value.byteLength === 0) continue;
      total += next.value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw refusal(413, "payload_too_large", null);
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function isOfflineFallbackError(error: unknown): boolean {
  if (!(error instanceof DirectMessageError)) return false;
  if (error.failure === "unreachable") return true;
  return (
    error.failure === "refused" &&
    (error.status === 502 || error.status === 503 || error.status === 504)
  );
}

export function createDirectMessages<Credentials extends DirectAccount>(
  dependencies: Dependencies<Credentials>,
) {
  let following: { key: string; gen: string; stop: AbortController } | null = null;
  // A follow waits to start because the account could not be read.
  let retrying = false;
  let listeners = 0;
  // The list for one account, from the read numbered `read`. `fresh` while nothing has changed it since the follow loop read it.
  let listed:
    | (DirectListed & {
        key: string;
        gen: string;
        read: number;
        fresh: boolean;
        offline: boolean;
      })
    | null = null;
  // Numbers each list read as it starts. A server's revision can go backwards after a reset, so it can't order reads.
  let reads = 0;
  let localGeneration = 0;
  let lastSettledKey: string | null = null;
  let startupReconcilePromise: Promise<void> | null = null;
  let cacheDisabled = false;
  // Per-(generation, conversationId) sequence guards so an older overlapping history read cannot overwrite a newer cached page.
  const historyReads = new Map<string, number>();
  const historyWritten = new Map<string, number>();

  const generation = () => `${dependencies.sessionGeneration?.() ?? 0}:${localGeneration}`;
  const isCurrent = async (gen: string, key: string): Promise<boolean> => {
    if (generation() !== gen) return false;
    const current = await dependencies.credentials().catch(() => null);
    return Boolean(current?.relayUrl && accountKey(current) === key && generation() === gen);
  };

  const toListed = ({
    viewerId,
    scope,
    conversations,
    revision,
    offline,
  }: DirectListed): DirectListed => ({
    viewerId,
    scope,
    conversations,
    ...(revision !== undefined ? { revision } : {}),
    ...(offline ? { offline: true } : {}),
  });
  const setListed = (next: typeof listed) => {
    const before = listed;
    listed = next;
    if (
      before?.key !== next?.key ||
      before?.gen !== next?.gen ||
      before?.conversations !== next?.conversations ||
      before?.offline !== next?.offline
    )
      dependencies.listedChanged();
  };

  async function reconcileStartup(account: DirectAccount | null): Promise<void> {
    if (startupReconcilePromise) return startupReconcilePromise;
    const nextKey = account?.relayUrl ? accountKey(account) : null;
    if (lastSettledKey === null) lastSettledKey = nextKey;
    const keepScope = account?.relayUrl ? directScope(account) : null;
    startupReconcilePromise = (async () => {
      if (!dependencies.cache) return;
      try {
        await dependencies.cache.reconcileScope(keepScope);
      } catch (error) {
        cacheDisabled = true;
        console.error("[desktop] direct cache startup reconciliation failed:", error);
      }
    })();
    return startupReconcilePromise;
  }

  const signedIn = async (): Promise<{ credentials: Credentials; gen: string }> => {
    for (;;) {
      const before = generation();
      const credentials = await dependencies.credentials();
      const after = generation();
      if (!credentials?.relayUrl) throw new DirectMessageError("signed-out", SIGNED_OUT);
      if (before === after) {
        if (!startupReconcilePromise) await reconcileStartup(credentials);
        return { credentials, gen: after };
      }
    }
  };
  /**
   * The one door for a window's call: it acts only while the account it names is signed in on the same server.
   * A conversation call names the scope its list came with. A member pick names its workspace's member ids,
   * which mean someone else on another server, so it names the account main admitted the pick on.
   */
  const as = async (viewer: DirectViewer): Promise<{ credentials: Credentials; gen: string }> => {
    const active = await signedIn();
    if (
      active.credentials.userId !== viewer.viewerId ||
      directScope(active.credentials) !== viewer.scope
    )
      throw new DirectMessageError("refused", OTHER_ACCOUNT);
    return active;
  };
  const asPicked = (
    viewerId: string,
    pick: DirectPick,
  ): Promise<{ credentials: Credentials; gen: string }> =>
    as({ viewerId, scope: directScope(pick.admitted) });
  // The window may leave the pick's workspace at any wait, so its check runs in the turn its request leaves.
  const postPicked = (
    credentials: Credentials,
    pick: DirectPick,
    path: string,
    body: unknown,
  ): Promise<unknown> => {
    pick.assertCurrent();
    return post(credentials, path, body);
  };

  async function rawCall(
    credentials: Credentials,
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    let response: Response;
    try {
      response = await dependencies.relayResponse(credentials, path, init);
    } catch (error) {
      if ((error as { name?: string } | null)?.name === "AbortError") throw error;
      throw new DirectMessageError("unreachable", UNREACHABLE);
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      throw refusal(
        response.status,
        typeof body?.code === "string" ? body.code : null,
        typeof body?.error === "string" ? body.error : null,
      );
    }
    return response;
  }

  async function call(
    credentials: Credentials,
    path: string,
    init: RequestInit = {},
  ): Promise<unknown> {
    const response = await rawCall(credentials, path, init);
    return (await response.json().catch(() => null)) as Record<string, unknown> | null;
  }

  /** A write changes the list, so the next read goes to the server. */
  async function post(credentials: Credentials, path: string, body: unknown): Promise<unknown> {
    try {
      return await call(credentials, path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } finally {
      if (listed?.key === accountKey(credentials)) listed = { ...listed, fresh: false };
    }
  }

  async function readList(
    credentials: Credentials,
    gen: string,
    fresh: boolean,
  ): Promise<DirectListed> {
    const read = ++reads;
    const answer = parseDirectConversationList(
      await call(credentials, DIRECT_ROUTES.conversations),
    );
    if (!answer)
      throw new DirectMessageError(
        "refused",
        "Your server sent conversations dohc could not read.",
        null,
        null,
        true,
      );
    const next = {
      key: accountKey(credentials),
      gen,
      viewerId: credentials.userId,
      scope: directScope(credentials),
      conversations: answer.conversations,
      revision: answer.revision,
      read,
      fresh,
      offline: false,
    };
    // A read that lands after the account or session changed must never return stale account data.
    if (!(await isCurrent(gen, next.key))) throw new DirectMessageError("refused", OTHER_ACCOUNT);
    // Reads overlap, so answers can arrive out of order. An older one would bring back a Notice already read.
    if (listed?.key === next.key && listed.gen === gen && listed.read > next.read)
      return toListed(listed);
    setListed(next);
    if (dependencies.cache && !cacheDisabled) {
      void dependencies.cache
        .writeConversations(
          next.scope,
          next.conversations,
          () => generation() === gen && !cacheDisabled,
        )
        .catch(() => undefined);
    }
    return toListed(next);
  }

  async function cachedList(credentials: Credentials, gen: string): Promise<DirectListed | null> {
    if (!dependencies.cache || cacheDisabled) return null;
    const key = accountKey(credentials);
    const scope = directScope(credentials);
    const snapshot = await dependencies.cache.read(scope);
    if (!(await isCurrent(gen, key))) throw new DirectMessageError("refused", OTHER_ACCOUNT);
    if (!snapshot || snapshot.conversations === null || cacheDisabled) return null;
    const next = {
      key,
      gen,
      viewerId: credentials.userId,
      scope,
      conversations: snapshot.conversations,
      read: listed?.key === key && listed.gen === gen ? listed.read : reads,
      fresh: false,
      offline: true,
    };
    setListed(next);
    return toListed(next);
  }

  async function wipeCache(): Promise<void> {
    localGeneration += 1;
    lastSettledKey = null;
    historyReads.clear();
    historyWritten.clear();
    if (listed) setListed(null);
    if (!dependencies.cache) return;
    try {
      await dependencies.cache.wipeAll();
      cacheDisabled = false;
    } catch (error) {
      cacheDisabled = true;
      console.error("[desktop] direct cache cleanup failed:", error);
    }
  }

  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms).unref?.();
    });

  async function follow(key: string, startGen: string, stop: AbortSignal): Promise<void> {
    let since = -1;
    while (!stop.aborted) {
      try {
        // Each request reads the session again, so a new token for the same account is used at once.
        // A read that fails is retried below like a failed request.
        let credentials: Credentials | null;
        let gen: string;
        for (;;) {
          const before = generation();
          credentials = await dependencies.credentials();
          const after = generation();
          if (stop.aborted) return;
          if (before === after) {
            gen = after;
            break;
          }
        }
        if (!credentials?.relayUrl || accountKey(credentials) !== key || gen !== startGen) {
          // This loop ends. Its record goes first, or a follow for an account signed in again would think it still runs.
          if (following?.stop.signal === stop) following = null;
          void ensureFollowing();
          return;
        }
        const answer = await call(
          credentials,
          `${DIRECT_ROUTES.activity}?since=${Math.max(since, 0)}&waitMs=${since < 0 ? 0 : DIRECT_ACTIVITY_MAX_WAIT_MS}`,
          { signal: stop },
        );
        const revision = (answer as { revision?: unknown } | null)?.revision;
        if (!Number.isSafeInteger(revision))
          throw new DirectMessageError("refused", "unreadable activity", null, null, true);
        const unchanged = since >= 0 && revision === since;
        // The first answer counts as a change: a window may be showing a failed read from while the server was away.
        if (!unchanged) {
          await readList(credentials, gen, true);
          if (stop.aborted) return;
          dependencies.changed();
        }
        since = revision as number;
        // A server that answers before its wait with nothing new would otherwise make this loop spin.
        if (unchanged) await pause(dependencies.retryMs ?? 1_000);
      } catch {
        if (stop.aborted) return;
        // The windows read the list again on this change; it must reach the server and fail, not repeat the last answer.
        if (listed?.key === key) setListed({ ...listed, fresh: false, offline: true });
        // Every failure is a change, so a window shows that the server is away instead of waiting to fail a send.
        // Not only the first: a server shutting down can fail this call and still answer the list read it starts.
        dependencies.changed();
        // The first retry comes soon, so that case settles in a second rather than a full wait.
        const first = since >= 0;
        since = -1;
        await pause(dependencies.retryMs ?? (first ? 1_000 : 15_000));
      }
    }
  }

  async function ensureFollowing(): Promise<void> {
    if (listeners === 0) return;
    let credentials: Credentials | null;
    let gen: string;
    try {
      for (;;) {
        const before = generation();
        credentials = await dependencies.credentials();
        const after = generation();
        if (listeners === 0) return;
        if (before === after) {
          gen = after;
          break;
        }
      }
    } catch {
      // A failed read is not a sign-out. A running follow reads the account again itself; with none, try again later.
      if (following || retrying) return;
      retrying = true;
      await pause(dependencies.retryMs ?? 15_000);
      retrying = false;
      return ensureFollowing();
    }
    // The last listener may have stopped while the account was read.
    if (listeners === 0) return;
    const key = credentials?.relayUrl ? accountKey(credentials) : null;
    if (listed && (listed.key !== key || listed.gen !== gen)) setListed(null);
    if (following?.key === key && following.gen === gen) return;
    following?.stop.abort();
    following = null;
    if (!credentials || key === null) return;
    const stop = new AbortController();
    following = { key, gen, stop };
    void follow(key, gen, stop.signal);
  }

  return {
    /** Starts following while anything listens. The returned function stops listening. */
    listen(): () => void {
      listeners += 1;
      void ensureFollowing();
      let done = false;
      return () => {
        if (done) return;
        done = true;
        listeners -= 1;
        if (listeners === 0) {
          following?.stop.abort();
          following = null;
        }
      };
    },
    /** The account changed: follow the new one, if anything listens. */
    accountChanged(): void {
      void ensureFollowing();
    },
    /** Drops in-memory list immediately (e.g. interim clear during token refresh) without wiping disk cache. */
    dropInMemory(): void {
      localGeneration += 1;
      historyReads.clear();
      historyWritten.clear();
      if (listed) setListed(null);
    },
    /** Reconciles leftover cache files once after startup without touching the current account's file. */
    reconcileStartup,
    /** Wipes disk cache and bumps generation; disables future cache reads fail-closed if cleanup fails. */
    wipeCache,
    /** Called once a login/account transition settles. Preserves disk cache on same-account rotation; wipes on sign-out or switch. */
    async accountSettled(account: DirectAccount | null): Promise<void> {
      const nextKey = account?.relayUrl ? accountKey(account) : null;
      const shouldWipe =
        cacheDisabled ||
        nextKey === null ||
        (lastSettledKey !== null && nextKey !== lastSettledKey);
      if (shouldWipe) {
        startupReconcilePromise ??= Promise.resolve();
        await wipeCache();
        lastSettledKey = nextKey;
      } else if (!startupReconcilePromise) {
        await reconcileStartup(account);
      } else {
        lastSettledKey = nextKey;
      }
      void ensureFollowing();
    },
    /** The active signed-in account's viewer scope, for account-scoped CLI/MCP callers. */
    async activeViewer(): Promise<DirectViewer> {
      const { credentials } = await signedIn();
      return { viewerId: credentials.userId, scope: directScope(credentials) };
    },
    /** The live list the follow loop read last, for `account` only. Never serves offline cache to Notices. */
    listed(account: DirectAccount): DirectListed | null {
      return listed &&
        !listed.offline &&
        listed.key === accountKey(account) &&
        listed.gen === generation() &&
        following?.key === listed.key
        ? toListed(listed)
        : null;
    },

    /** The signed-in account's conversations, and who that account is. Windows learn `viewerId` here. */
    async list(): Promise<DirectListed> {
      const { credentials, gen } = await signedIn();
      void ensureFollowing();
      if (
        listed?.fresh &&
        !listed.offline &&
        listed.key === accountKey(credentials) &&
        listed.gen === gen
      )
        return toListed(listed);
      try {
        return await readList(credentials, gen, false);
      } catch (error) {
        if (!isOfflineFallbackError(error)) throw error;
        const cached = await cachedList(credentials, gen);
        if (cached) return cached;
        throw error;
      }
    },

    /** The newest page, or the page before `before`. */
    async history(
      viewer: DirectViewer,
      conversationId: string,
      before?: number,
      limit?: number,
    ): Promise<DirectHistoryPage> {
      const { credentials, gen } = await as(viewer);
      const key = accountKey(credentials);
      const cacheEligible =
        before === undefined &&
        (limit === undefined || limit >= DIRECT_CACHE_MAX_MESSAGES_PER_CONVERSATION);
      const historySlot = `${gen}\n${conversationId}`;
      const historySeq = cacheEligible ? (historyReads.get(historySlot) ?? 0) + 1 : 0;
      if (cacheEligible) historyReads.set(historySlot, historySeq);
      const params = new URLSearchParams();
      if (before !== undefined) params.set("before", String(before));
      if (limit !== undefined) params.set("limit", String(limit));
      const query = params.size > 0 ? `?${params.toString()}` : "";
      try {
        const page = parseDirectMessagePage(
          await call(
            credentials,
            `${conversationPath(DIRECT_ROUTES.messages, conversationId)}${query}`,
          ),
        );
        if (!page || page.conversationId !== conversationId)
          throw new DirectMessageError(
            "refused",
            "Your server sent messages dohc could not read.",
            null,
            null,
            true,
          );
        if (!(await isCurrent(gen, key))) throw new DirectMessageError("refused", OTHER_ACCOUNT);
        if (
          dependencies.cache &&
          !cacheDisabled &&
          cacheEligible &&
          (historyWritten.get(historySlot) ?? 0) < historySeq
        ) {
          historyWritten.set(historySlot, historySeq);
          void dependencies.cache
            .writePage(
              directScope(credentials),
              page,
              () =>
                generation() === gen &&
                !cacheDisabled &&
                historyWritten.get(historySlot) === historySeq,
            )
            .catch(() => undefined);
        }
        return page;
      } catch (error) {
        if (
          !dependencies.cache ||
          cacheDisabled ||
          before !== undefined ||
          !isOfflineFallbackError(error)
        )
          throw error;
        const snapshot = await dependencies.cache.read(directScope(credentials));
        if (!(await isCurrent(gen, key))) throw new DirectMessageError("refused", OTHER_ACCOUNT);
        const cached = cacheDisabled ? undefined : snapshot?.pages[conversationId];
        if (!cached) throw error;
        if (limit !== undefined && cached.messages.length > limit) {
          return {
            conversationId: cached.conversationId,
            messages: cached.messages.slice(-limit),
            more: true,
            offline: true,
          };
        }
        return { ...cached, offline: true };
      }
    },

    async resolve(viewerId: string, pick: DirectPick): Promise<DirectResolution> {
      const { credentials } = await asPicked(viewerId, pick);
      const resolved = parseDirectResolution(
        await postPicked(credentials, pick, DIRECT_ROUTES.resolve, { person: pick.person }),
      );
      if (!resolved)
        throw new DirectMessageError(
          "refused",
          "Your server sent a person dohc could not read.",
          null,
          null,
          true,
        );
      return resolved;
    },

    /** Sends one message. The caller keeps `messageId` for Try again, so a retry never sends twice. */
    async send(
      input: { messageId: string; body: string; attachmentIds?: readonly string[] } & (
        | { viewer: DirectViewer; conversationId: string }
        | { viewerId: string; pick: DirectPick }
      ),
    ): Promise<DirectSendResult> {
      // A direct message belongs to no workspace, so it links no file.
      if (extractChatFileReferences(input.body).length > 0)
        throw new DirectMessageError("refused", "Files can't be linked in a direct message.");
      const { messageId, body, attachmentIds } = input;
      const attached = Boolean(attachmentIds && attachmentIds.length > 0);
      if (attached) {
        if (
          attachmentIds!.length > DIRECT_ATTACHMENTS_MAX_PER_MESSAGE ||
          !attachmentIds!.every(isDirectId) ||
          new Set(attachmentIds).size !== attachmentIds!.length
        )
          throw new DirectMessageError("refused", "Invalid direct message attachments.");
        if (Buffer.byteLength(body) > DIRECT_MESSAGE_BODY_MAX_BYTES)
          throw new DirectMessageError("refused", "Message is too long.");
      }
      const route = attached ? DIRECT_ROUTES.sendAttached : DIRECT_ROUTES.send;
      const payload = {
        messageId,
        body,
        ...(attached ? { attachmentIds } : {}),
      };
      const result = parseDirectSendResult(
        "pick" in input
          ? await postPicked(
              (await asPicked(input.viewerId, input.pick)).credentials,
              input.pick,
              route,
              { ...payload, person: input.pick.person },
            )
          : await post((await as(input.viewer)).credentials, route, {
              ...payload,
              conversationId: input.conversationId,
            }),
      );
      if (!result)
        throw new DirectMessageError(
          "refused",
          "Your server answered in a way dohc could not read. Check the conversation before sending again.",
        );
      return result;
    },

    async uploadAttachment(
      viewer: DirectViewer,
      input: { filename: string; mimeType?: string; bytes: Uint8Array },
    ): Promise<DirectAttachment> {
      const { credentials, gen } = await as(viewer);
      if (!isDirectAttachmentFilename(input.filename))
        throw new DirectMessageError("refused", "Attachment filename is invalid.");
      if (input.bytes.byteLength < 1 || input.bytes.byteLength > DIRECT_ATTACHMENT_MAX_BYTES)
        throw new DirectMessageError(
          "refused",
          input.bytes.byteLength < 1
            ? "Attachment cannot be empty."
            : `Attachment exceeds the ${DIRECT_ATTACHMENT_MAX_BYTES} byte limit.`,
        );
      const rawMime = input.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      const mimeType = isDirectAttachmentMimeType(rawMime) ? rawMime : "application/octet-stream";
      const answer = parseDirectAttachment(
        await call(credentials, DIRECT_ROUTES.uploadAttachment, {
          method: "POST",
          headers: {
            [DIRECT_ATTACHMENT_FILENAME_HEADER]: encodeURIComponent(input.filename),
            "content-type": mimeType,
          },
          body: new Uint8Array(input.bytes),
        }),
      );
      if (!answer)
        throw new DirectMessageError(
          "refused",
          "Your server answered in a way dohc could not read.",
          null,
          null,
          true,
        );
      if (!(await isCurrent(gen, accountKey(credentials))))
        throw new DirectMessageError("refused", OTHER_ACCOUNT);
      return answer;
    },

    async deleteStagedAttachment(viewer: DirectViewer, attachmentId: string): Promise<void> {
      const { credentials } = await as(viewer);
      await call(credentials, stagedAttachmentPath(attachmentId), { method: "DELETE" });
    },

    async downloadAttachment(
      viewer: DirectViewer,
      conversationId: string,
      attachmentId: string,
    ): Promise<{ bytes: Uint8Array; mimeType: string }> {
      const { credentials, gen } = await as(viewer);
      const response = await rawCall(
        credentials,
        attachmentPath(DIRECT_ROUTES.downloadAttachment, conversationId, attachmentId),
        { method: "GET" },
      );
      const bytes = await readBoundedBytes(response, DIRECT_ATTACHMENT_MAX_BYTES);
      if (!(await isCurrent(gen, accountKey(credentials))))
        throw new DirectMessageError("refused", OTHER_ACCOUNT);
      const rawMime =
        response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      const mimeType = isDirectAttachmentMimeType(rawMime) ? rawMime : "application/octet-stream";
      return { bytes, mimeType };
    },

    async previewAttachment(
      viewer: DirectViewer,
      conversationId: string,
      attachmentId: string,
    ): Promise<{ dataUrl: string }> {
      const { bytes, mimeType } = await this.downloadAttachment(
        viewer,
        conversationId,
        attachmentId,
      );
      if (!isSafeRasterImage(mimeType, bytes))
        throw new DirectMessageError("refused", "Attachment cannot be previewed.");
      return { dataUrl: `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}` };
    },

    async deleteAttachment(
      viewer: DirectViewer,
      conversationId: string,
      attachmentId: string,
    ): Promise<void> {
      const { credentials } = await as(viewer);
      try {
        await call(
          credentials,
          attachmentPath(DIRECT_ROUTES.deleteAttachment, conversationId, attachmentId),
          { method: "DELETE" },
        );
      } finally {
        if (listed?.key === accountKey(credentials)) listed = { ...listed, fresh: false };
      }
    },

    async read(viewer: DirectViewer, conversationId: string, seq: number): Promise<void> {
      await post(
        (await as(viewer)).credentials,
        conversationPath(DIRECT_ROUTES.read, conversationId),
        { seq },
      );
    },

    async block(viewer: DirectViewer, conversationId: string, blocked: boolean): Promise<void> {
      await post(
        (await as(viewer)).credentials,
        conversationPath(DIRECT_ROUTES.block, conversationId),
        { blocked },
      );
    },
  };
}

export type DirectMessages = ReturnType<typeof createDirectMessages>;

const DARWIN_SYSTEM_LINKS = new Set(["/var", "/tmp", "/etc"]);

interface RealParentOptions {
  platform?: NodeJS.Platform;
  systemLinks?: ReadonlySet<string>;
}

async function assertRealParentChain(
  parentDir: string,
  options?: RealParentOptions,
): Promise<void> {
  const platform = options?.platform ?? process.platform;
  const systemLinks = options?.systemLinks ?? DARWIN_SYSTEM_LINKS;
  const isExemptDarwinLink = (dir: string) => platform === "darwin" && systemLinks.has(dir);
  const parentStats = await lstat(parentDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT")
      throw new DirectMessageError("refused", "Destination directory does not exist.");
    throw error;
  });
  if (parentStats.isSymbolicLink()) {
    if (!isExemptDarwinLink(parentDir)) {
      throw new DirectMessageError(
        "refused",
        "Refusing to write attachment inside a symlinked directory.",
      );
    }
    const targetStats = await stat(parentDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT")
        throw new DirectMessageError("refused", "Destination directory does not exist.");
      throw error;
    });
    if (!targetStats.isDirectory())
      throw new DirectMessageError("refused", "Destination parent must be a directory.");
  } else if (!parentStats.isDirectory()) {
    throw new DirectMessageError("refused", "Destination parent must be a directory.");
  }
  let current = dirname(parentDir);
  let previous = parentDir;
  while (current !== previous) {
    const stats = await lstat(current).catch(() => null);
    if (stats?.isSymbolicLink() && !isExemptDarwinLink(current)) {
      throw new DirectMessageError(
        "refused",
        "Refusing to write attachment inside a symlinked directory.",
      );
    }
    previous = current;
    current = dirname(current);
  }
}

/** Writes downloaded attachment bytes atomically, refusing symlink or junction destinations and parents. */
export async function writeDirectAttachmentFile(
  destination: string,
  bytes: Uint8Array,
  options?: RealParentOptions,
): Promise<void> {
  const resolved = resolve(destination);
  await assertRealParentChain(dirname(resolved), options);
  const existing = await lstat(resolved).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing) {
    if (existing.isSymbolicLink())
      throw new DirectMessageError("refused", "Refusing to write attachment to a symlink.");
    if (!existing.isFile())
      throw new DirectMessageError("refused", "Destination must be a file path.");
  }
  await atomicReplaceFile(resolved, async (temporary) => {
    await writeFile(temporary, bytes, { mode: 0o600 });
  });
}
