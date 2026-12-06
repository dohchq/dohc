import { useEffect, useSyncExternalStore } from "react";
import { actorHueSlot } from "@dohc/workspace-contracts/actor-presentation";
import {
  DIRECT_ATTACHMENT_REMOVED_BODY,
  directAttachmentSummary,
  type DirectConversation,
  type DirectMessage,
  type DirectPerson,
} from "@dohc/security-contract/direct-messages";
import type { ChatMessageRecord, DohcDesktopBridge } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { ownPresentation, relayPresentation } from "./actorPresentation";
import { keepChatView } from "./chatViewCache";

// The signed-in account's direct conversations, shared by every Chats view in
// this window. They belong to the account on its server, not to a workspace,
// so a workspace switch keeps them and a change of account starts over.

/** The account a list was read as. Each conversation call names it, so main sends it only to that account on that server. */
export interface DirectViewer {
  viewerId: string;
  scope: string;
}

export type DirectListState =
  | { status: "loading" }
  | { status: "signed-out" }
  // `failure`: the latest read failed; the list is the one read before it.
  | {
      status: "ready";
      viewerId: string;
      scope: string;
      conversations: readonly DirectConversation[];
      revision: number;
      offline: boolean;
      failure: string | null;
    }
  | { status: "failed"; message: string };

/** The messages a conversation showed, and whether earlier ones were left to read. */
export interface DirectShown {
  messages: readonly DirectMessage[];
  more: boolean;
  offline?: boolean;
}

type Api = Pick<
  DohcDesktopBridge,
  | "directConversations"
  | "directMarkRead"
  | "directBlock"
  | "onDirectChanged"
  | "onCloudSessionChanged"
>;

const LIST_FAILED = "dohc could not read your direct messages.";

export function createDirectStore(api: Api) {
  let state: DirectListState = { status: "loading" };
  const listeners = new Set<() => void>();
  // Moves with each change of account. An answer read for an older one is dropped.
  let session = 0;
  let sessionKey: string | null | undefined;
  let reading = false;
  let again = false;
  let stopChanged: (() => void) | null = null;
  let followingSession = false;
  // The newest seq this computer told the server it read, per conversation.
  const readSent = new Map<string, number>();
  // Unsent typing and each failed send's id, so Try again never sends twice.
  const drafts = new Map<string, string>();
  // Told when New message hands over to a conversation, so one already showing takes the words and focus.
  const handedOff = new Set<(key: string) => void>();
  // Conversations New message handed over to whose composer hasn't taken focus yet.
  const focusOn = new Set<string>();
  const unsent = new Map<
    string,
    { messageId: string; body: string; attachmentIds: readonly string[] }
  >();
  // What each conversation last showed, so it shows again at once while it reads.
  const shown = new Map<string, DirectShown>();
  // Why the last send failed, until a send works. A list read that fails the same way files no notice of its own.
  let sendFailure: string | null = null;

  const set = (next: DirectListState) => {
    state = next;
    for (const listener of [...listeners]) listener();
  };
  const patch = (
    conversationId: string,
    change: (conversation: DirectConversation) => DirectConversation,
  ) => {
    if (state.status !== "ready") return;
    set({
      ...state,
      conversations: state.conversations.map((entry) =>
        entry.conversationId === conversationId ? change(entry) : entry,
      ),
    });
  };

  async function refresh(): Promise<void> {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      do {
        again = false;
        const mine = session;
        try {
          const result = await api.directConversations({});
          if (mine !== session) continue;
          if (!result.available) set({ status: "signed-out" });
          else {
            // A mark read still on its way keeps the row read.
            const conversations = result.conversations.map((conversation) => {
              const sent = readSent.get(conversation.conversationId);
              return sent !== undefined && sent >= conversation.last.seq
                ? { ...conversation, unread: 0 }
                : conversation;
            });
            set({
              status: "ready",
              viewerId: result.viewerId,
              scope: result.scope,
              conversations,
              revision: result.revision ?? (state.status === "ready" ? state.revision : 0),
              offline: result.offline === true,
              failure: null,
            });
          }
        } catch (cause) {
          if (mine !== session) continue;
          const message = ipcErrorMessage(cause, LIST_FAILED);
          set(
            state.status === "ready"
              ? { ...state, failure: message }
              : { status: "failed", message },
          );
        }
      } while (again);
    } finally {
      reading = false;
    }
  }

  // Account changes are followed for the store's whole life, not only while a view shows it.
  // Otherwise a switch made with Chats closed would leave the last account's list and words here.
  function followSession() {
    if (followingSession) return;
    followingSession = true;
    api.onCloudSessionChanged(({ sessionKey: key, phase }) => {
      // The first event counts too: a read started before it may be for the account signed in before.
      if (key !== sessionKey) {
        sessionKey = key;
        session += 1;
        readSent.clear();
        drafts.clear();
        focusOn.clear();
        unsent.clear();
        shown.clear();
        sendFailure = null;
        set({ status: "loading" });
      }
      if (phase === "ready" && listeners.size > 0) void refresh();
    });
  }

  // The account the list belongs to. Every call names it, so main refuses one made for an account no longer signed in.
  const viewer = (): DirectViewer => {
    if (state.status !== "ready") throw new Error("Direct messages are not loaded yet.");
    return { viewerId: state.viewerId, scope: state.scope };
  };

  return {
    snapshot: () => state,
    session: () => session,
    viewer,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      followSession();
      if (!stopChanged) {
        stopChanged = api.onDirectChanged(() => void refresh());
        void refresh();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stopChanged?.();
          stopChanged = null;
        }
      };
    },
    refresh,
    /** Marks the conversation read up to `seq`, once per seq. A failed mark reads the list again. */
    markRead(conversationId: string, seq: number): void {
      // A read mark never waits on a list: one made before the list read is dropped with nothing lost.
      if (state.status !== "ready") return;
      if ((readSent.get(conversationId) ?? -1) >= seq) return;
      readSent.set(conversationId, seq);
      patch(conversationId, (conversation) =>
        conversation.unread === 0 || conversation.last.seq > seq
          ? conversation
          : { ...conversation, unread: 0 },
      );
      const mine = session;
      api
        .directMarkRead({ viewerId: state.viewerId, scope: state.scope, conversationId, seq })
        .catch(() => {
          if (mine !== session) return;
          if (readSent.get(conversationId) === seq) readSent.delete(conversationId);
          void refresh();
        });
    },
    /** Blocks or unblocks the other person, as `viewer`. Rejects with the server's reason. */
    async setBlocked(
      viewer: DirectViewer,
      conversationId: string,
      blocked: boolean,
    ): Promise<void> {
      const mine = session;
      await api.directBlock({ ...viewer, conversationId, blocked });
      if (mine !== session) return;
      patch(conversationId, (conversation) => ({
        ...conversation,
        person: { ...conversation.person, blocked },
      }));
      void refresh();
    },
    shown: (conversationId: string) => shown.get(conversationId),
    /** Keeps what a conversation shows, for the account `forSession` read it as. */
    keepShown(conversationId: string, forSession: number, view: DirectShown): void {
      if (forSession !== session) return;
      keepChatView(shown, conversationId, view);
    },
    draft: (key: string) => drafts.get(key) ?? "",
    setDraft(key: string, value: string): void {
      if (value) drafts.set(key, value);
      else drafts.delete(key);
    },
    /**
     * Hands New message over to `key`: its composer takes focus, and `value` unless it holds words
     * of its own. True when it took the words.
     */
    handOff(key: string, value: string): boolean {
      const took = value.trim() !== "" && !drafts.get(key)?.trim();
      if (took) drafts.set(key, value);
      focusOn.add(key);
      for (const listener of [...handedOff]) listener(key);
      return took;
    },
    /** True once after a hand-over to `key`: the composer that asks takes focus. */
    takeFocus: (key: string) => focusOn.delete(key),
    onHandOff(listener: (key: string) => void): () => void {
      handedOff.add(listener);
      return () => handedOff.delete(listener);
    },
    /** The id to send `body` + ordered `attachmentIds` with: reuses a failed send's id only when both match. */
    messageIdFor(key: string, body: string, attachmentIds: readonly string[] = []): string {
      const failed = unsent.get(key);
      if (
        failed &&
        failed.body === body &&
        failed.attachmentIds.length === attachmentIds.length &&
        failed.attachmentIds.every((id, index) => id === attachmentIds[index])
      )
        return failed.messageId;
      const messageId = crypto.randomUUID().replaceAll("-", "");
      unsent.set(key, { messageId, body, attachmentIds: [...attachmentIds] });
      return messageId;
    },
    sent(key: string, messageId: string): void {
      if (unsent.get(key)?.messageId === messageId) unsent.delete(key);
      sendFailure = null;
    },
    sendFailed(message: string): void {
      sendFailure = message;
    },
    sendFailure: () => sendFailure,
  };
}

export type DirectStore = ReturnType<typeof createDirectStore>;

const stores = new WeakMap<object, DirectStore>();

/** The window's store. Each bridge gets its own, so a test's fresh bridge starts empty. */
export function directStore(): DirectStore {
  const api = bridge();
  let store = stores.get(api);
  if (!store) {
    store = createDirectStore(api);
    stores.set(api, store);
  }
  return store;
}

export function useDirectConversations(): { state: DirectListState; store: DirectStore } {
  const store = directStore();
  const state = useSyncExternalStore(store.subscribe, store.snapshot);
  return { state, store };
}

const noSubscription = () => () => {};

export const DIRECT_LIST_IDENTITY = "direct-list";

/** While a failed read's row stands, the list keeps reading; the row goes once a read works. */
export function useDirectListRecovery(
  rows: readonly { identity?: string }[],
  clear: (identity: string) => void,
) {
  const filed = rows.some((row) => row.identity === DIRECT_LIST_IDENTITY);
  const store = directStore();
  const read = useSyncExternalStore(filed ? store.subscribe : noSubscription, () => {
    const state = store.snapshot();
    return filed && state.status === "ready" && state.failure === null;
  });
  useEffect(() => {
    if (read) clear(DIRECT_LIST_IDENTITY);
  }, [clear, read]);
}

export function useDirectUnread(enabled: boolean): number {
  const store = directStore();
  return useSyncExternalStore(enabled ? store.subscribe : noSubscription, () => {
    const state = store.snapshot();
    if (!enabled || state.status !== "ready" || state.offline) return 0;
    return state.conversations.reduce((sum, c) => (c.person.blocked ? sum : sum + c.unread), 0);
  });
}

export function directPersonName(person: Pick<DirectPerson, "name">): string {
  return person.name ?? "Someone";
}

/** A person's color, the same on every computer. */
export function directPresentation(personId: string, viewerId: string | null) {
  return personId === viewerId ? ownPresentation : relayPresentation(actorHueSlot(personId));
}

/** Suppresses the relay's fallback attachment summary when attachment chips render it directly. */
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

/** Updates a message list locally after an attachment is deleted. */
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

/** A direct message as the chat list draws it. */
export function directMessageRecord(
  conversationId: string,
  message: DirectMessage,
  viewerId: string | null,
): ChatMessageRecord {
  const self = message.authorId === viewerId;
  return {
    id: message.messageId,
    threadId: conversationId,
    presentation: directPresentation(message.authorId, viewerId),
    authorKind: "human",
    // Your own messages read "You", as your posts in a Group do, whether the
    // server named them or this window just sent them.
    authorDisplayName: self ? "You" : (message.authorName ?? "Someone"),
    authorUserId: message.authorId,
    body: directDisplayBody(message),
    createdAtMs: message.createdAtMs,
  };
}

/**
 * Merges a page into what is shown, by seq. Seqs count every message, so a
 * newest page that starts past the next seq after the unbroken run shown would
 * leave a gap: it replaces what is shown instead. A sent message already past
 * the gap doesn't count, or a gap wider than a page would never close.
 */
export function mergeDirectPage(
  shown: readonly DirectMessage[],
  page: { messages: readonly DirectMessage[] },
  newest: boolean,
): DirectMessage[] {
  if (page.messages.length === 0) return [...shown];
  if (newest && shown.length > 0 && page.messages[0]!.seq > directShownThrough(shown) + 1)
    return [...page.messages];
  const bySeq = new Map(shown.map((message) => [message.seq, message]));
  for (const message of page.messages) bySeq.set(message.seq, message);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * The newest seq shown with every message before it, back to the first shown. A send answered after
 * someone else's message took the seq before it leaves a gap; what is past the gap is not read yet.
 */
export function directShownThrough(shown: readonly DirectMessage[]): number {
  let through = shown[0]?.seq ?? 0;
  for (const message of shown.slice(1)) {
    if (message.seq !== through + 1) break;
    through = message.seq;
  }
  return through;
}

/** How a shown conversation is named to chatsOnScreen, so its Notice reads while it shows. */
export function directScreenKey(conversationId: string): string {
  return `direct:${conversationId}`;
}
