import { accountWords, type ServerProblemKind } from "@dohc/interface-words/account";
import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { workspaceWords } from "@dohc/interface-words/workspace";
import {
  DIRECT_ATTACHMENT_MAX_BYTES,
  DIRECT_ATTACHMENTS_MAX_PER_MESSAGE,
  DIRECT_MESSAGE_BODY_MAX_BYTES,
  directAttachmentSummary,
  directMimeForFilename,
  type DirectAttachment,
  type DirectMemberPick,
  type DirectMessage,
} from "@dohc/security-contract/direct-messages";
import { KeyboardAwareLegendList } from "@legendapp/list/keyboard";
import {
  LegendList,
  type LegendListRef,
  type OnViewableItemsChangedInfo,
  type ViewabilityConfig,
} from "@legendapp/list/react-native";
import { File } from "expo-file-system";
import { Stack, useLocalSearchParams } from "expo-router";
import { SymbolView } from "expo-symbols";
import { ArrowUp, Ban, Ellipsis, Plus } from "../icons";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
} from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccountStores, useDirectState, useSignIn } from "../account/AccountProvider";
import { ProblemLine } from "../account/ProblemLine";
import { HeaderButton } from "../AndroidHeader";
import { choose } from "../confirm";
import { dockOffset } from "../conversation/Composer";
import { NewLine, useJumpToUnread, useUnreadOnce } from "../conversation/JumpToLatest";
import { MessageRow } from "../conversation/MessageRow";
import {
  conversationItems,
  directUnread,
  personAuthor,
  timeOf,
  type ConversationItem,
} from "../conversation/serverMessages";
import type { Message } from "../conversation/types";
import { useVisible } from "../conversation/useVisible";
import { haptics } from "../haptics";
import { ActionPill } from "../notices/ActionPill";
import { OfflineBand } from "../notices/OfflineBand";
import { useShowToast } from "../notices/Toast";
import {
  formatByteSize,
  pickChatDocuments,
  pickChatMedia,
  safeUploadContentType,
} from "../server/binaryFiles";
import { ServerError, shownProblem } from "../server/client";
import {
  directDisplayBody,
  directPersonName,
  directShownThrough,
  mergeDirectPage,
  readRefreshedDirectWindow,
  removeDirectAttachment,
  sanitizeDirectAttachmentFilename,
  shouldReloadDirectHistory,
  visibleDirectReadSeq,
} from "../server/directStore";
import { DirectMessageAttachments, DirectStagedStrip } from "./DirectAttachments";
import {
  createMobileDirectStagingController,
  stageMobileDirectAttachment,
} from "./directAttachmentActions";
import { sendLanding } from "./sendLanding";
import { serverName } from "../server/origin";
import { phoneWrites } from "../server/phoneWrites";
import { useTheme, workspaceMarkFills } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { EmptyLine, HoldRow, ScreenFailure } from "../workspace/ListStates";
import { useServerUnreachable } from "../workspace/serverUnreachable";
import { useFailureReport } from "../workspace/useView";

const param = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const ON_SCREEN: ViewabilityConfig = { viewAreaCoveragePercentThreshold: 1 };
/** A send that no Try again can land: the person blocks you, storage is full, or the server refused it. */
const sendRefused = (error: unknown) =>
  (error instanceof ServerError &&
    (error.code === "direct_blocked" || error.code === "direct_limit_reached")) ||
  shownProblem(error) === "refused";
const keyOf = (item: ConversationItem) => item.key;
const typeOf = (item: ConversationItem) => item.type;
type Drafts = ReturnType<typeof useAccountStores>["drafts"];

type HistoryState =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly cause?: string }
  | {
      readonly status: "ready";
      readonly conversationId: string | null;
      readonly fromCache: boolean;
      readonly messages: readonly DirectMessage[];
      readonly more: boolean;
      readonly olderLoading: boolean;
    };

const toMessage = (m: DirectMessage, viewerId: string): Message => {
  const display = directDisplayBody(m);
  return {
    id: m.messageId,
    author: personAuthor(
      m.authorId,
      m.authorId === viewerId ? chatWords.you : (m.authorName ?? "Someone"),
      workspaceMarkFills,
    ),
    at: timeOf(m.createdAtMs),
    minute: Math.floor(m.createdAtMs / 60_000),
    run: {
      createdAtMs: m.createdAtMs,
      authorKind: "human",
      authorDisplayName: m.authorName ?? "",
      authorGroup: m.authorId,
      authorUserId: m.authorId,
    },
    body: display === "" ? [] : [{ text: display }],
  };
};

export function DirectConversationScreen() {
  const params = useLocalSearchParams<{
    id?: string | string[];
    name?: string | string[];
    workspaceId?: string | string[];
    memberId?: string | string[];
    blocked?: string | string[];
  }>();
  const routeId = param(params.id) ?? "";
  const initialPick: DirectMemberPick | null = useMemo(() => {
    const workspaceId = param(params.workspaceId);
    const memberId = param(params.memberId);
    return routeId === "new" && workspaceId && memberId ? { workspaceId, memberId } : null;
  }, [routeId, params.workspaceId, params.memberId]);

  const { drafts } = useAccountStores();
  const { direct, state: directState } = useDirectState();
  const signIn = useSignIn();
  const theme = useTheme();
  const visible = useVisible();
  const unreachable = useServerUnreachable() !== null;
  const showToast = useShowToast();
  const { report: reportFailure, clear: clearFailure } = useFailureReport();
  const listRef = useRef<LegendListRef>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [activeId, setActiveId] = useState<string | null>(
    routeId && routeId !== "new" ? routeId : null,
  );
  useEffect(() => setActiveId(routeId && routeId !== "new" ? routeId : null), [routeId]);

  const conversation = useMemo(
    () =>
      activeId
        ? (directState.conversations.find((c) => c.conversationId === activeId) ?? null)
        : null,
    [activeId, directState.conversations],
  );
  const name = conversation
    ? directPersonName(conversation.person)
    : (param(params.name) ?? "Direct message");
  const blocked = conversation ? conversation.person.blocked : param(params.blocked) === "1";
  const server = serverName(signIn.origin);

  const [history, setHistory] = useState<HistoryState>(() =>
    activeId === null
      ? {
          status: "ready",
          conversationId: null,
          fromCache: false,
          messages: [],
          more: false,
          olderLoading: false,
        }
      : { status: "loading" },
  );
  const historyRef = useRef(history);
  historyRef.current = history;
  const [staging] = useState(() => createMobileDirectStagingController());
  const [staged, setStaged] = useState<readonly DirectAttachment[]>([]);
  const [uploading, setUploading] = useState(0);
  const [needsReload, setNeedsReload] = useState(false);
  const [historyProblem, setHistoryProblem] = useState<ServerProblemKind | null>(null);
  const [olderError, setOlderError] = useState<{
    readonly before: number;
    readonly text: string;
  } | null>(null);
  // Every message that has been on screen. Kept out of state, so scrolling draws nothing until the read mark moves.
  const onScreenRef = useRef(new Set<string>());
  const [readThrough, setReadThrough] = useState(0);
  const promotedIdRef = useRef<string | null>(null);
  const newestReq = useRef(0);
  const olderReq = useRef(0);
  const loadedRevisionRef = useRef<number | null>(null);
  const pendingRefreshOlderRef = useRef(false);
  const listRevisionRef = useRef<number | null>(null);
  listRevisionRef.current = directState.live ? directState.revision : null;
  const loadRef = useRef<(before?: number) => Promise<void>>(async () => {});
  const olderFailureId = activeId ? `direct:older:${activeId}` : null;

  useEffect(() => {
    if (!olderFailureId) return;
    return () => clearFailure(olderFailureId);
  }, [olderFailureId, clearFailure]);

  useEffect(() => {
    if (promotedIdRef.current !== null && promotedIdRef.current === activeId) {
      promotedIdRef.current = null;
      return;
    }
    onScreenRef.current = new Set();
    setReadThrough(0);
    setNeedsReload(false);
    setHistoryProblem(null);
    setOlderError(null);
    loadedRevisionRef.current = null;
    pendingRefreshOlderRef.current = false;
    if (!direct || !activeId) {
      setHistory({
        status: "ready",
        conversationId: null,
        fromCache: false,
        messages: [],
        more: false,
        olderLoading: false,
      });
      return;
    }
    let cancelled = false;
    setHistory({ status: "loading" });
    void direct.cachedMessages(activeId).then((cached) => {
      if (cancelled || !signIn.isCurrent() || !cached) return;
      setHistory((cur) =>
        cur.status === "ready"
          ? cur
          : {
              status: "ready",
              conversationId: activeId,
              fromCache: true,
              messages: cached.messages,
              more: cached.more,
              olderLoading: false,
            },
      );
    });
    return () => {
      cancelled = true;
    };
  }, [direct, activeId, signIn]);

  const load = useCallback(
    async (before?: number, refreshOlder = false) => {
      if (!direct || !activeId) return;
      const req = before === undefined ? newestReq : olderReq;
      const mine = ++req.current;
      const loadRev = before === undefined ? listRevisionRef.current : null;
      const revBehind =
        before === undefined &&
        loadRev !== null &&
        loadedRevisionRef.current !== null &&
        loadRev !== loadedRevisionRef.current;
      const effectiveRefreshOlder =
        before === undefined && (refreshOlder || pendingRefreshOlderRef.current || revBehind);
      if (effectiveRefreshOlder) pendingRefreshOlderRef.current = true;
      const targetOldestSeq =
        effectiveRefreshOlder && historyRef.current.status === "ready"
          ? (historyRef.current.messages[0]?.seq ?? null)
          : null;
      if (before !== undefined) {
        setOlderError(null);
        if (olderFailureId) clearFailure(olderFailureId);
        setHistory((cur) => (cur.status === "ready" ? { ...cur, olderLoading: true } : cur));
      }
      try {
        const page =
          before === undefined
            ? await readRefreshedDirectWindow(
                (cursor) =>
                  direct.readMessages(activeId, cursor === undefined ? {} : { before: cursor }),
                targetOldestSeq,
                () => mine === req.current && signIn.isCurrent(),
              )
            : await direct.readMessages(activeId, { before });
        if (!page || mine !== req.current || !signIn.isCurrent()) return;
        if (before === undefined) {
          pendingRefreshOlderRef.current = false;
          if (loadRev !== null) loadedRevisionRef.current = loadRev;
          setNeedsReload(false);
          setHistoryProblem(null);
        } else {
          setOlderError(null);
          if (olderFailureId) clearFailure(olderFailureId);
        }
        setHistory((cur) => {
          const prev = cur.status === "ready" && cur.conversationId === activeId ? cur : null;
          const messages = mergeDirectPage(prev?.messages ?? [], page, before === undefined);
          const joined =
            before === undefined &&
            prev !== null &&
            prev.messages.length > 0 &&
            messages[0]?.seq === prev.messages[0]?.seq;
          return {
            status: "ready",
            conversationId: activeId,
            fromCache: before === undefined ? false : (prev?.fromCache ?? false),
            messages,
            more: joined ? prev.more : page.more,
            olderLoading: before === undefined ? (prev?.olderLoading ?? false) : false,
          };
        });
      } catch (error) {
        if (mine !== req.current || !signIn.isCurrent()) return;
        const problem = shownProblem(error);
        if (before === undefined && problem !== null) setHistoryProblem(problem);
        if (before !== undefined) {
          const text = problem
            ? accountWords.problem(problem, server)
            : "dohc could not load earlier messages.";
          setOlderError({ before, text });
          if (olderFailureId) {
            reportFailure(
              olderFailureId,
              "dohc could not load earlier messages.",
              problem ? text : undefined,
              () => void loadRef.current(before),
            );
          }
        }
        setHistory((cur) =>
          cur.status === "ready"
            ? { ...cur, olderLoading: before === undefined ? cur.olderLoading : false }
            : {
                status: "failed",
                cause: problem ? accountWords.problem(problem, server) : undefined,
              },
        );
      }
    },
    [direct, activeId, signIn, server, olderFailureId, clearFailure, reportFailure],
  );
  loadRef.current = load;

  useEffect(() => {
    if (!activeId) return;
    void load();
    const n = newestReq;
    const o = olderReq;
    return () => {
      n.current += 1;
      o.current += 1;
    };
  }, [activeId, load]);

  useEffect(() => {
    if (activeId && !directState.live) setNeedsReload(true);
  }, [activeId, directState.live]);

  const lastSeq = conversation?.last.seq ?? 0;
  const shownThrough = history.status === "ready" ? directShownThrough(history.messages) : null;
  const endSeq = history.status === "ready" ? (history.messages.at(-1)?.seq ?? 0) : 0;
  useEffect(() => {
    if (
      shouldReloadDirectHistory({
        activeId,
        directLive: directState.live,
        needsReload,
        historyProblem,
        lastSeq,
        shownThrough,
        endSeq,
        listRevision: directState.revision,
        loadedRevision: loadedRevisionRef.current,
      })
    ) {
      const revChanged =
        directState.revision !== null &&
        loadedRevisionRef.current !== null &&
        directState.revision !== loadedRevisionRef.current;
      setNeedsReload(false);
      void load(undefined, revChanged);
    }
  }, [
    activeId,
    directState.live,
    directState.revision,
    needsReload,
    historyProblem,
    lastSeq,
    shownThrough,
    endSeq,
    load,
  ]);

  const messages = history.status === "ready" ? history.messages : null;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const updateReadThrough = useCallback(() => {
    const shown = historyRef.current;
    setReadThrough(
      shown.status === "ready"
        ? visibleDirectReadSeq(shown.messages, onScreenRef.current, visibleRef.current)
        : 0,
    );
  }, []);
  useEffect(() => updateReadThrough(), [messages, visible, updateReadThrough]);
  const freshForActive =
    history.status === "ready" && !history.fromCache && history.conversationId === activeId;
  useEffect(() => {
    if (
      direct &&
      activeId &&
      conversation &&
      freshForActive &&
      conversation.unread > 0 &&
      readThrough > 0
    )
      direct.markRead(activeId, readThrough);
  }, [direct, activeId, conversation, freshForActive, readThrough]);

  // Where the unread messages started when the conversation opened, kept as read marks land.
  // Require a fresh read for the active DM so cached or prior-DM pages never misplace the New line.
  const unread = useUnreadOnce(activeId ?? "", freshForActive && conversation !== null, () =>
    directUnread(messages ?? [], signIn.userId, conversation?.unread ?? 0),
  );

  const messageById = useMemo(
    () => new Map((messages ?? []).map((message) => [message.messageId, message] as const)),
    [messages],
  );
  // Each message keeps its drawn object while the page keeps it, so its row doesn't draw again.
  const drawn = useMemo(() => new WeakMap<DirectMessage, Message>(), [signIn.userId]);
  const items = useMemo(
    () =>
      messages
        ? conversationItems(
            messages.map((m) => {
              const kept = drawn.get(m);
              if (kept) return kept;
              const made = toMessage(m, signIn.userId);
              drawn.set(m, made);
              return made;
            }),
            Date.now(),
            [],
            unread,
          )
        : [],
    [messages, drawn, signIn.userId, unread],
  );
  const { trackViewable, pill: jumpToUnread } = useJumpToUnread(items, unread, listRef);
  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: OnViewableItemsChangedInfo<ConversationItem>) => {
      const known = onScreenRef.current;
      let added = false;
      for (const { item } of viewableItems) {
        if (item.type !== "message" || known.has(item.message.id)) continue;
        known.add(item.message.id);
        added = true;
      }
      if (added) updateReadThrough();
      trackViewable(viewableItems);
    },
    [updateReadThrough, trackViewable],
  );

  const retryKey =
    activeId ?? (initialPick ? `pick:${initialPick.workspaceId}:${initialPick.memberId}` : null);
  // The conversation on screen now, which a send or pick that resolves later checks before it paints.
  const retryKeyRef = useRef(retryKey);
  retryKeyRef.current = retryKey;
  useEffect(() => {
    return () => {
      const next = staging.discardAbandoned(
        direct && signIn.isCurrent() ? (id) => direct.deleteStagedAttachment(id) : null,
      );
      setStaged(next);
      setUploading(0);
    };
  }, [staging, retryKey, direct, signIn]);
  const draftKey = retryKey
    ? JSON.stringify(["direct", signIn.origin, signIn.userId, retryKey])
    : null;
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<{
    readonly text: string;
    readonly retryable: boolean;
  } | null>(null);
  const [composerHeight, setComposerHeight] = useState(64);
  const [blocking, setBlocking] = useState(false);
  const clearSendError = useCallback(() => setSendError(null), []);

  const pickAttachments = useCallback(() => {
    if (!phoneWrites || !direct || blocked || sending) return;
    const mineKey = retryKeyRef.current;
    const mineGen = staging.generation();
    const isCurrent = () =>
      mountedRef.current &&
      signIn.isCurrent() &&
      retryKeyRef.current === mineKey &&
      staging.generation() === mineGen;
    void choose({
      title: workspaceWords.addFiles,
      options: [{ label: workspaceWords.photosAndVideos }, { label: workspaceWords.chooseFiles }],
    }).then(async (picked) => {
      if (picked === null || !isCurrent()) return;
      let files;
      try {
        files = picked === 0 ? await pickChatMedia() : await pickChatDocuments();
      } catch {
        if (isCurrent()) showToast({ tone: "failure", title: workspaceWords.fileUploadFailed });
        return;
      }
      if (!files.length || !isCurrent()) return;
      setUploading((count) => count + 1);
      try {
        let count = staging.list().length;
        for (const pickedFile of files) {
          const temp = new File(pickedFile.uri);
          try {
            if (!isCurrent()) continue;
            if (count >= DIRECT_ATTACHMENTS_MAX_PER_MESSAGE) {
              showToast({
                tone: "failure",
                title: `You can attach up to ${DIRECT_ATTACHMENTS_MAX_PER_MESSAGE} files per message.`,
              });
              break;
            }
            const filename = sanitizeDirectAttachmentFilename(pickedFile.name);
            if (!filename) {
              showToast({
                tone: "failure",
                title: `Invalid filename "${pickedFile.name}".`,
              });
              continue;
            }
            const knownSize = pickedFile.size ?? temp.size;
            if (knownSize > DIRECT_ATTACHMENT_MAX_BYTES) {
              showToast({
                tone: "failure",
                title: `"${filename}" exceeds the ${formatByteSize(DIRECT_ATTACHMENT_MAX_BYTES)} limit.`,
              });
              continue;
            }
            const bytes = await temp.bytes();
            if (!isCurrent()) continue;
            if (bytes.byteLength === 0 || bytes.byteLength > DIRECT_ATTACHMENT_MAX_BYTES) {
              showToast({
                tone: "failure",
                title:
                  bytes.byteLength === 0
                    ? `"${filename}" is empty.`
                    : `"${filename}" exceeds the ${formatByteSize(DIRECT_ATTACHMENT_MAX_BYTES)} limit.`,
              });
              continue;
            }
            const mimeType = safeUploadContentType(directMimeForFilename(filename), bytes);
            const added = await stageMobileDirectAttachment({
              upload: () => direct.uploadAttachment({ filename, mimeType, bytes }),
              deleteStaged: (id) => direct.deleteStagedAttachment(id),
              isCurrent,
              onStaged: (uploaded) => setStaged(staging.add(uploaded)),
              onError: (error) => {
                const problem = shownProblem(error);
                showToast({
                  tone: "failure",
                  title: `dohc could not upload "${pickedFile.name}".`,
                  body: problem ? accountWords.problem(problem, server) : undefined,
                });
              },
            });
            if (added) count += 1;
          } finally {
            try {
              if (temp.exists) temp.delete();
            } catch {}
          }
        }
      } finally {
        if (isCurrent()) setUploading((count) => Math.max(0, count - 1));
      }
    });
  }, [direct, blocked, sending, signIn, showToast, server, staging]);

  const removeStaged = useCallback(
    (attachmentId: string) => {
      setStaged(
        staging.remove(attachmentId, direct ? (id) => direct.deleteStagedAttachment(id) : null),
      );
    },
    [direct, staging],
  );

  const deleteAttachment = useCallback(
    async (attachment: DirectAttachment) => {
      if (!direct || !activeId) return;
      try {
        await direct.deleteAttachment(activeId, attachment.attachmentId);
        if (!signIn.isCurrent()) return;
        setHistory((cur) =>
          cur.status === "ready"
            ? { ...cur, messages: removeDirectAttachment(cur.messages, attachment.attachmentId) }
            : cur,
        );
        void load(undefined, true);
      } catch (error) {
        if (!signIn.isCurrent()) return;
        const problem = shownProblem(error);
        showToast({
          tone: "failure",
          title: `dohc could not delete "${attachment.filename}".`,
          body: problem ? accountWords.problem(problem, server) : undefined,
        });
      }
    },
    [direct, activeId, signIn, load, showToast, server],
  );

  // Takes the composer's text, and clears its field only once the message is sent.
  const submit = useCallback(
    async (text: string, clear: () => void) => {
      const body = text.trim();
      const attachments = staging.list();
      const attachmentIds = attachments.map((entry) => entry.attachmentId);
      if (
        !phoneWrites ||
        !direct ||
        (!body && attachmentIds.length === 0) ||
        !retryKey ||
        sending ||
        uploading > 0 ||
        blocked
      )
        return;
      if (new TextEncoder().encode(body).length > DIRECT_MESSAGE_BODY_MAX_BYTES)
        return setSendError({ text: "Message is too long.", retryable: false });
      const target = activeId
        ? { conversationId: activeId }
        : initialPick
          ? { person: initialPick }
          : null;
      if (!target) return;
      const messageId = direct.messageIdFor(retryKey, body, attachmentIds);
      const sentDraftKey = draftKey;
      const finishSend = staging.beginSend(attachmentIds);
      const send = () =>
        direct.sendMessage({
          ...target,
          messageId,
          body,
          ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        });
      const recordSent = (result: { conversationId: string; seq: number }): DirectMessage => {
        direct.sent(retryKey, messageId);
        const mine: DirectMessage = {
          seq: result.seq,
          messageId,
          authorId: signIn.userId,
          authorName: null,
          body: body || directAttachmentSummary(attachments),
          createdAtMs: Date.now(),
          ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
        };
        direct.recordSentMessage(result.conversationId, mine);
        return mine;
      };
      // A send that fails once another conversation is on screen: its toast's Try again sends the same message, with
      // its attachments, to the same person, as the composer that sent it would have.
      const failedAway = (problem: ServerProblemKind | null, retryable: boolean) =>
        showToast({
          tone: "failure",
          title: `dohc could not send your message to ${name}.`,
          body: problem ? accountWords.problem(problem, server) : undefined,
          ...(retryable
            ? {
                action: {
                  label: noticesWords.tryAgain,
                  onPress: () =>
                    void send().then(
                      (result) => {
                        if (!signIn.isCurrent()) return;
                        recordSent(result);
                        if (sentDraftKey) drafts.take(sentDraftKey);
                        haptics.landed();
                      },
                      (error: unknown) => {
                        if (!signIn.isCurrent()) return;
                        const refused = sendRefused(error);
                        if (refused)
                          for (const id of attachmentIds)
                            void direct.deleteStagedAttachment(id).catch(() => undefined);
                        failedAway(shownProblem(error), !refused);
                      },
                    ),
                },
              }
            : {}),
        });
      setSending(true);
      setSendError(null);
      try {
        const result = await send();
        if (!signIn.isCurrent()) {
          finishSend({ committed: true });
          return;
        }
        const landing = sendLanding(retryKey, retryKeyRef.current, mountedRef.current);
        if (sentDraftKey && landing.takeDraft) drafts.take(sentDraftKey);
        if (landing.clear) clear();
        setStaged(finishSend({ committed: true }));
        haptics.landed();
        const mine = recordSent(result);
        if (!landing.paint) return;
        if (!activeId) {
          promotedIdRef.current = result.conversationId;
          setActiveId(result.conversationId);
        }
        setHistory((cur) => {
          const prev =
            cur.status === "ready" && cur.conversationId === result.conversationId ? cur : null;
          return {
            status: "ready",
            conversationId: result.conversationId,
            fromCache: prev?.fromCache ?? false,
            messages: mergeDirectPage(prev?.messages ?? [], { messages: [mine] }, false),
            more: prev?.more ?? false,
            olderLoading: prev?.olderLoading ?? false,
          };
        });
        requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
      } catch (error) {
        if (!signIn.isCurrent()) {
          finishSend({ committed: false, definitiveFailure: false });
          return;
        }
        const code = error instanceof ServerError ? error.code : null;
        const problem = shownProblem(error);
        const definitiveFailure = sendRefused(error);
        finishSend({
          committed: false,
          definitiveFailure,
          deleteStaged: (id) => direct.deleteStagedAttachment(id),
        });
        // Another conversation's composer is on screen: its error line and Try again would act on that one's text.
        if (!sendLanding(retryKey, retryKeyRef.current, mountedRef.current).paint)
          return failedAway(problem, !definitiveFailure);
        if (code === "direct_blocked")
          setSendError({ text: `You can't send messages to ${name}.`, retryable: false });
        else if (code === "direct_limit_reached")
          setSendError({ text: "Direct message storage limit reached.", retryable: false });
        else {
          setSendError({
            text: problem
              ? accountWords.problem(problem, server)
              : "dohc could not send your message.",
            retryable: problem !== "refused",
          });
        }
      } finally {
        setSending(false);
      }
    },
    [
      direct,
      retryKey,
      draftKey,
      drafts,
      sending,
      uploading,
      blocked,
      activeId,
      initialPick,
      signIn,
      name,
      server,
      staging,
      showToast,
    ],
  );

  const toggleBlock = useCallback(
    async (nextBlocked: boolean) => {
      if (!phoneWrites || !direct || !activeId || blocking) return;
      setBlocking(true);
      try {
        await direct.setBlocked(activeId, nextBlocked);
      } catch (error) {
        if (!signIn.isCurrent()) return;
        const problem = shownProblem(error);
        showToast({
          tone: "failure",
          title: nextBlocked ? `dohc could not block ${name}.` : `dohc could not unblock ${name}.`,
          body: problem ? accountWords.problem(problem, server) : undefined,
        });
      } finally {
        setBlocking(false);
      }
    },
    [direct, activeId, blocking, signIn, showToast, name, server],
  );

  const openMenu = useCallback(async () => {
    if (!phoneWrites || !activeId) return;
    const picked = await choose({
      title: name,
      options: [
        blocked ? { label: `Unblock ${name}` } : { label: `Block ${name}`, destructive: true },
      ],
    });
    if (picked === 0) void toggleBlock(!blocked);
  }, [activeId, name, blocked, toggleBlock]);

  const unblock = useCallback(() => void toggleBlock(false), [toggleBlock]);
  // The header's button keeps one function, so the header isn't set again while the menu's choices change.
  const openMenuRef = useRef(openMenu);
  openMenuRef.current = openMenu;
  const pressMenu = useCallback(() => void openMenuRef.current(), []);

  const retryAll = useCallback(() => {
    direct?.retry();
    void load();
  }, [direct, load]);
  const reload = useCallback(() => void load(), [load]);

  const showFooter = phoneWrites || blocked;
  const List = phoneWrites ? KeyboardAwareLegendList : LegendList;
  const ready = phoneWrites && !sending && uploading === 0 && !blocked && retryKey !== null;
  const activeProblem = directState.problem ?? historyProblem;
  const showProblemBar = history.status === "ready" && activeProblem !== null && !unreachable;

  const menu = Platform.OS === "android" && phoneWrites && activeId !== null;
  const screenOptions = useMemo(
    () => ({
      title: name,
      headerRight: menu
        ? () => <HeaderButton label="Conversation options" icon={Ellipsis} onPress={pressMenu} />
        : undefined,
    }),
    [name, menu, pressMenu],
  );
  const attachmentError = useCallback(
    (title: string) => showToast({ tone: "failure", title }),
    [showToast],
  );
  const renderItem = useCallback(
    ({ item }: { item: ConversationItem }) => {
      if (item.type === "day") {
        return (
          <View style={styles.dayRow}>
            <Text style={[styles.day, { color: theme.muted, backgroundColor: theme.panel2 }]}>
              {item.label}
            </Text>
          </View>
        );
      }
      if (item.type === "unread") return <NewLine />;
      const raw = messageById.get(item.message.id);
      return (
        <MessageRow
          message={item.message}
          continued={item.continued}
          afterExtras={item.afterExtras}
          footer={
            direct && activeId && raw?.attachments?.length ? (
              <DirectMessageAttachments
                direct={direct}
                signIn={signIn}
                conversationId={activeId}
                attachments={raw.attachments}
                canDelete={phoneWrites && raw.authorId === signIn.userId}
                onDelete={deleteAttachment}
                onError={attachmentError}
              />
            ) : undefined
          }
        />
      );
    },
    [theme, messageById, direct, activeId, signIn, deleteAttachment, attachmentError],
  );
  const more = history.status === "ready" && history.more;
  const olderLoading = history.status === "ready" && history.olderLoading;
  const oldestSeq = messages?.[0]?.seq;
  const listHeader = useMemo(
    () =>
      olderError ? (
        <View style={styles.olderProblem}>
          <ProblemLine text={olderError.text} onRetry={() => void load(olderError.before)} />
        </View>
      ) : more ? (
        <View style={styles.olderWrap}>
          <ActionPill
            label={olderLoading ? "Loading…" : "Show earlier messages"}
            disabled={olderLoading}
            onPress={() => void load(oldestSeq)}
          />
        </View>
      ) : null,
    [olderError, more, olderLoading, oldestSeq, load],
  );
  const listEmpty = useMemo(
    () => <EmptyLine text={`This is the start of your conversation with ${name}.`} />,
    [name],
  );
  const contentContainerStyle = useMemo(
    () => ({ paddingBottom: showFooter ? composerHeight + 16 : 24 }),
    [showFooter, composerHeight],
  );

  return (
    <View style={[styles.screen, { backgroundColor: theme.bg }]}>
      <Stack.Screen options={screenOptions} />
      {Platform.OS === "ios" && phoneWrites && activeId ? (
        <Stack.Toolbar placement="right">
          <Stack.Toolbar.Button
            icon="ellipsis.circle"
            accessibilityLabel="Conversation options"
            onPress={pressMenu}
          />
        </Stack.Toolbar>
      ) : null}
      <OfflineBand onRetry={reload} />
      {showProblemBar ? (
        <View style={[styles.problem, { borderBottomColor: theme.line }]}>
          <ProblemLine text={accountWords.problem(activeProblem, server)} onRetry={retryAll} />
        </View>
      ) : null}
      {history.status === "loading" ? (
        <HoldRow />
      ) : history.status === "failed" ? (
        <ScreenFailure
          text="dohc could not read this conversation."
          cause={history.cause}
          onRetry={retryAll}
        />
      ) : (
        <View style={styles.screen}>
          <List
            ref={listRef}
            data={items}
            keyExtractor={keyOf}
            getItemType={typeOf}
            estimatedItemSize={64}
            alignItemsAtEnd
            initialScrollAtEnd
            maintainScrollAtEnd
            maintainVisibleContentPosition
            onViewableItemsChanged={onViewableItemsChanged}
            viewabilityConfig={ON_SCREEN}
            keyboardDismissMode="interactive"
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={contentContainerStyle}
            ListHeaderComponent={listHeader}
            ListEmptyComponent={listEmpty}
            renderItem={renderItem}
          />
          {jumpToUnread}
        </View>
      )}
      {showFooter ? (
        <DirectComposer
          drafts={drafts}
          draftKey={draftKey}
          name={name}
          blocked={blocked}
          canUnblock={phoneWrites && activeId !== null}
          blocking={blocking}
          onUnblock={unblock}
          sendError={sendError}
          onClearSendError={clearSendError}
          staged={staged}
          sending={sending}
          uploading={uploading > 0}
          ready={ready}
          onRemoveStaged={removeStaged}
          onPickAttachments={pickAttachments}
          onSubmit={submit}
          onLayoutHeight={setComposerHeight}
        />
      ) : null}
    </View>
  );
}

/**
 * The composer owns the field's text, so typing draws only the composer. Its text comes from the draft store when the
 * conversation opens, goes back there when it closes, and clears only once a send succeeds.
 */
const DirectComposer = memo(function DirectComposer({
  drafts,
  draftKey,
  name,
  blocked,
  canUnblock,
  blocking,
  onUnblock,
  sendError,
  onClearSendError,
  staged,
  sending,
  uploading,
  ready,
  onRemoveStaged,
  onPickAttachments,
  onSubmit,
  onLayoutHeight,
}: {
  drafts: Drafts;
  draftKey: string | null;
  name: string;
  blocked: boolean;
  canUnblock: boolean;
  blocking: boolean;
  onUnblock(): void;
  sendError: { readonly text: string; readonly retryable: boolean } | null;
  onClearSendError(): void;
  staged: readonly DirectAttachment[];
  sending: boolean;
  uploading: boolean;
  /** Sending is open apart from the field's text: writes on, nothing sending or uploading, not blocked. */
  ready: boolean;
  onRemoveStaged(attachmentId: string): void;
  onPickAttachments(): void;
  onSubmit(text: string, clear: () => void): Promise<void>;
  onLayoutHeight(height: number): void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const draftRef = useRef("");
  const [draft, setDraftState] = useState("");
  const setDraft = useCallback((next: string) => {
    draftRef.current = next;
    setDraftState(next);
  }, []);
  useEffect(() => {
    if (!draftKey) {
      setDraft("");
      return;
    }
    const epoch = drafts.epoch;
    setDraft(drafts.take(draftKey));
    return () => {
      if (draftRef.current !== "") drafts.set(draftKey, draftRef.current, epoch);
    };
  }, [drafts, draftKey, setDraft]);
  const clear = useCallback(() => setDraft(""), [setDraft]);
  const submit = useCallback(() => void onSubmit(draftRef.current, clear), [onSubmit, clear]);
  const onChangeText = useCallback(
    (text: string) => {
      setDraft(text);
      if (sendError) onClearSendError();
    },
    [setDraft, sendError, onClearSendError],
  );
  const onLayout = useCallback(
    (e: LayoutChangeEvent) => onLayoutHeight(e.nativeEvent.layout.height),
    [onLayoutHeight],
  );
  const canSend = ready && (draft.trim().length > 0 || staged.length > 0);
  return (
    <KeyboardStickyView offset={dockOffset(insets.bottom)} style={styles.sticky}>
      <View
        onLayout={onLayout}
        style={[
          styles.bar,
          {
            paddingBottom: Math.max(insets.bottom - 4 + (Platform.OS === "android" ? 8 : 0), 8),
            backgroundColor: theme.bg,
            borderTopColor: theme.line,
          },
        ]}
      >
        {blocked ? (
          <View style={styles.blockedRow}>
            <Ban size={16} color={theme.muted} strokeWidth={2} />
            <Text style={[styles.blockedText, { color: theme.muted }]}>
              {`You blocked ${name}. They can't message you.`}
            </Text>
            {canUnblock ? (
              <ActionPill label="Unblock" disabled={blocking} onPress={onUnblock} />
            ) : null}
          </View>
        ) : (
          <>
            {sendError ? (
              sendError.retryable ? (
                <ProblemLine text={sendError.text} onRetry={submit} />
              ) : (
                <Text style={[styles.errorText, { color: theme.danger }]} accessibilityRole="alert">
                  {sendError.text}
                </Text>
              )
            ) : null}
            <DirectStagedStrip attachments={staged} disabled={sending} onRemove={onRemoveStaged} />
            <View style={styles.composerRow}>
              <Pressable
                disabled={sending || uploading}
                accessibilityRole="button"
                accessibilityLabel={workspaceWords.addFiles}
                onPress={onPickAttachments}
                android_ripple={ripple(theme, false)}
                style={({ pressed }) => [styles.send, pressOpacity(pressed, 0.85)]}
              >
                <SymbolView
                  name="plus"
                  size={18}
                  weight="semibold"
                  tintColor={theme.muted}
                  fallback={<Plus size={20} color={theme.muted} strokeWidth={2.2} />}
                />
              </Pressable>
              <View
                style={[
                  styles.field,
                  { backgroundColor: theme.field, borderColor: theme.fieldLine },
                ]}
              >
                <TextInput
                  value={draft}
                  onChangeText={onChangeText}
                  placeholder={`Message ${name}`}
                  placeholderTextColor={theme.subtle}
                  accessibilityLabel={`Message ${name}`}
                  multiline
                  editable={!sending}
                  style={[styles.input, { color: theme.ink }]}
                />
              </View>
              <Pressable
                disabled={!canSend}
                accessibilityRole="button"
                accessibilityLabel={chatWords.sendMessage}
                accessibilityState={{ disabled: !canSend, busy: sending }}
                onPress={submit}
                android_ripple={ripple(theme, false, theme.bg)}
                style={({ pressed }) => [
                  styles.send,
                  canSend && { backgroundColor: theme.accent },
                  pressOpacity(pressed, 0.85),
                ]}
              >
                <SymbolView
                  name="arrow.up"
                  size={18}
                  weight="bold"
                  tintColor={canSend ? theme.bg : theme.subtle}
                  fallback={
                    <ArrowUp
                      size={20}
                      color={canSend ? theme.bg : theme.subtle}
                      strokeWidth={2.5}
                    />
                  }
                />
              </Pressable>
            </View>
          </>
        )}
      </View>
    </KeyboardStickyView>
  );
});

const styles = StyleSheet.create({
  screen: { flex: 1 },
  problem: { paddingHorizontal: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  olderWrap: { alignItems: "center", paddingVertical: 10 },
  olderProblem: { paddingHorizontal: 16, paddingVertical: 6 },
  dayRow: { alignItems: "center", paddingTop: 12, paddingBottom: 6 },
  day: {
    fontSize: 12,
    fontWeight: "600",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 11,
    overflow: "hidden",
  },
  sticky: { position: "absolute", left: 0, right: 0, bottom: 0 },
  bar: { paddingHorizontal: 12, paddingTop: 6, borderTopWidth: StyleSheet.hairlineWidth },
  composerRow: { flexDirection: "row", alignItems: "flex-end", gap: 8 },
  field: {
    flex: 1,
    minHeight: 44,
    maxHeight: 132,
    borderRadius: 22,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 10,
    justifyContent: "center",
  },
  input: { fontSize: 17, lineHeight: 22, padding: 0 },
  send: {
    width: TOUCH,
    height: TOUCH,
    borderRadius: TOUCH / 2,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  errorText: { fontSize: 15, lineHeight: 20, paddingVertical: 6 },
  blockedRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8 },
  blockedText: { flex: 1, fontSize: 15, lineHeight: 20 },
});
