import { chatWords } from "@dohc/interface-words/notices";
import { Trash2 } from "lucide-react";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type {
  ChannelThreadRecord,
  ChatDecisionRecord,
  ChatFileReferenceInput,
  ChatMessageRecord,
  SendChatMessageResult,
  StartChannelThreadResult,
} from "../../ipc/bridgeContract";
import { CHAT_SESSION_HELD, refusalCode } from "../../ipc/errorWords";
import type { NoticeTarget } from "../../notices/noticeTarget";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { ShellErrorReporter, ShellNoticeClear } from "../shell/useShellError";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { CopyButton } from "../ui/CopyButton";
import { SecondaryButton } from "../ui/controls";
import { PendingStateAt } from "../ui/PendingState";
import { usePendingPhase } from "../ui/useShownAfter";

export interface PendingSendInput {
  conversation: string;
  queue?: string;
  threadId?: string;
  start?: { channelId: string; lane: "posts" | "chat" };
  parentMessageId?: string;
  body: string;
  options?: string[];
  fileReferences?: ChatFileReferenceInput[];
  target: NoticeTarget;
}

export interface PendingSend extends PendingSendInput {
  id: string;
  newThreadId?: string;
  stamp?: string | null;
  state: "queued" | "sending" | "held" | "failed" | "lost";
  reason?: string;
  maySent?: boolean;
  lookFirst?: boolean;
}

export interface PendingSaved {
  id: string;
  conversation: string;
  threadId: string;
  message?: ChatMessageRecord;
  thread?: ChannelThreadRecord;
  viewerAuthorId?: string;
  decision?: ChatDecisionRecord;
  waitsForTrust?: boolean;
  failure?: string;
}

const session = {
  known: false,
  key: null as string | null,
  changing: false,
  epoch: 0,
  readFailed: false,
};
let stopSession: (() => void) | null = null;
let paused = false;
let openWorkspace: string | null = null;
let version = 0;
const stores = new Map<string, ReturnType<typeof createStore>>();
const announced = new Set<string>();
const guardListeners = new Set<() => void>();
const changed = () => {
  version += 1;
  for (const listener of guardListeners) listener();
};

function readSession(): void {
  const at = session.epoch;
  session.readFailed = false;
  changed();
  bridge()
    .cloudStatus({})
    .then(
      (status) => {
        if (at === session.epoch && status.settled) learn(status.sessionKey ?? null);
      },
      () => {
        if (at !== session.epoch) return;
        session.readFailed = true;
        changed();
      },
    );
}

function learn(key: string | null): void {
  Object.assign(session, { known: true, key, changing: false });
  for (const store of stores.values()) store.settle();
  changed();
}

function startSession(): void {
  if (stopSession !== null) return;
  stopSession = bridge().onCloudSessionChanged(({ sessionKey, phase, settled }) => {
    session.epoch += 1;
    session.readFailed = false;
    for (const store of stores.values()) store.lose();
    if (phase === "ready" && settled) learn(sessionKey);
    else {
      session.changing = true;
      changed();
    }
  });
  readSession();
}

const issuing = () => session.known && !session.changing && !paused;

export function sessionAtPress(): { epoch: number; stamp: Promise<string | null | undefined> } {
  const epoch = session.epoch;
  if (session.known) return { epoch, stamp: Promise.resolve(session.key) };
  if (session.readFailed) readSession();
  const stamp = new Promise<string | null | undefined>((resolve) => {
    const check = () => {
      if (session.epoch === epoch && !session.readFailed && !session.known) return;
      guardListeners.delete(check);
      resolve(session.epoch === epoch && session.known ? session.key : undefined);
    };
    guardListeners.add(check);
  });
  return { epoch, stamp };
}

export const sessionMovedSince = (epoch: number) => session.epoch !== epoch;

export function resetPendingSendsForTests(): void {
  stopSession?.();
  stopSession = null;
  Object.assign(session, { known: false, key: null, changing: false, epoch: 0, readFailed: false });
  paused = false;
  openWorkspace = null;
  stores.clear();
  announced.clear();
  guardListeners.clear();
}

function createStore(workspaceId: string) {
  let rows: PendingSend[] = [];
  const savedListeners = new Set<(saved: PendingSaved) => void>();
  const inFlight = new Set<string>();
  const queueOf = (row: PendingSend) => row.queue ?? row.conversation;
  const dropIfDone = () => {
    if (openWorkspace !== workspaceId && rows.length === 0) stores.delete(workspaceId);
  };
  const update = (id: string, patch: Partial<PendingSend>) => {
    rows = rows.map((row) => (row.id === id ? { ...row, ...patch } : row));
    changed();
  };
  const remove = (id: string) => {
    rows = rows.filter((row) => row.id !== id);
    announced.delete(id);
    changed();
    dropIfDone();
  };
  const release = (row: PendingSend): Partial<PendingSend> =>
    row.stamp === session.key
      ? { state: "queued" }
      : { state: "failed", reason: chatWords.notSent, maySent: false };

  const issue = (row: PendingSend) => {
    const common = {
      workspaceId,
      messageId: row.id,
      sessionKey: row.stamp ?? null,
      body: row.body,
      ...(row.options ? { needsDecision: true, options: row.options } : {}),
      ...(row.fileReferences?.length ? { fileReferences: row.fileReferences } : {}),
    };
    return row.start
      ? bridge().startChannelThread({ ...common, ...row.start, threadId: row.newThreadId })
      : bridge().sendChatMessage({
          ...common,
          threadId: row.threadId ?? "",
          ...(row.parentMessageId ? { parentMessageId: row.parentMessageId } : {}),
        });
  };

  const lookUp = async (row: PendingSend): Promise<ChatMessageRecord | null> => {
    const threads = row.start
      ? (
          await bridge().listChannelThreads({
            workspaceId,
            channelId: row.start.channelId,
            lane: row.start.lane,
          })
        ).threads
          .map((thread) => thread.id)
          .filter((id) => row.start?.lane === "chat" || id === row.newThreadId)
      : [row.threadId ?? ""];
    for (const threadId of threads) {
      const { messages } = await bridge().listChatMessages({ workspaceId, threadId });
      const found = messages.find((message) => message.id === row.id);
      if (found) return found;
    }
    return null;
  };

  const emit = (event: PendingSaved) => {
    for (const listener of savedListeners) listener(event);
  };
  const saved = (row: PendingSend, result: Omit<PendingSaved, "id" | "conversation">) => {
    remove(row.id);
    emit({ ...result, id: row.id, conversation: row.conversation });
  };
  const savedFrom = (result: SendChatMessageResult | StartChannelThreadResult) =>
    "failure" in result
      ? { threadId: result.message.threadId, failure: result.failure }
      : { ...result, threadId: result.message.threadId };

  const failed = async (row: PendingSend, error: unknown) => {
    const found = await lookUp(row).catch(() => undefined);
    if (found) return saved(row, { threadId: found.threadId });
    update(row.id, {
      state: "failed",
      reason: ipcErrorMessage(error, "dohc could not send this message."),
      maySent: found === undefined,
    });
  };

  const attempt = async (row: PendingSend) => {
    inFlight.add(queueOf(row));
    update(row.id, { state: "sending" });
    const at = session.epoch;
    try {
      const found = row.lookFirst ? await lookUp(row).catch(() => undefined) : null;
      if (found === undefined) update(row.id, { state: "failed", maySent: true });
      else if (found) saved(row, { threadId: found.threadId });
      else if (openWorkspace !== workspaceId || !issuing() || row.stamp !== session.key)
        update(row.id, session.changing ? { state: "held" } : release(row));
      else if (rows.some((each) => each.id === row.id)) saved(row, savedFrom(await issue(row)));
    } catch (error) {
      if (refusalCode(error) !== CHAT_SESSION_HELD) await failed(row, error);
      else if (at !== session.epoch && session.known && !session.changing)
        update(row.id, release(row));
      else update(row.id, { state: "held" });
    }
    inFlight.delete(queueOf(row));
    pump();
  };

  const pump = () => {
    if (openWorkspace !== workspaceId || !issuing()) return;
    for (const row of rows) {
      if (row.state !== "queued" || inFlight.has(queueOf(row)) || row.stamp !== session.key)
        continue;
      void attempt(row);
    }
  };

  return {
    workspaceId,
    rows: (): readonly PendingSend[] => rows,
    visible: (row: PendingSend) =>
      row.state !== "lost" &&
      (row.stamp === undefined ? !session.known : session.known && row.stamp === session.key),
    send(input: PendingSendInput) {
      const known = session.known;
      rows = [
        ...rows,
        {
          ...input,
          id: `message-${crypto.randomUUID()}`,
          ...(input.start ? { newThreadId: `thread-${crypto.randomUUID()}` } : {}),
          ...(known ? { stamp: session.key } : {}),
          state: known && !session.changing ? "queued" : "held",
        },
      ];
      changed();
      pump();
    },
    retry(id: string) {
      const row = rows.find((each) => each.id === id);
      if (!row) return;
      if (row.stamp === undefined) return readSession();
      if (row.state !== "failed" || !session.known || row.stamp !== session.key) return;
      rows = [
        ...rows.filter((each) => each.id !== id),
        {
          ...row,
          lookFirst: true,
          state: session.changing ? "held" : "queued",
          reason: undefined,
          maySent: false,
        },
      ];
      changed();
      pump();
    },
    discard: remove,
    reshow: emit,
    onSaved(listener: (saved: PendingSaved) => void) {
      savedListeners.add(listener);
      return () => void savedListeners.delete(listener);
    },
    settle() {
      for (const row of rows) {
        if (row.stamp === undefined && row.state === "held")
          update(row.id, {
            stamp: session.key,
            state: "failed",
            reason: chatWords.notSent,
            maySent: false,
          });
        else if (row.state === "held" || row.state === "queued") update(row.id, release(row));
      }
      pump();
    },
    lose() {
      for (const row of rows)
        if (row.stamp === undefined && row.state === "held") update(row.id, { state: "lost" });
    },
    reopen() {
      dropIfDone();
      pump();
    },
    pump,
  };
}

export type PendingSendStore = ReturnType<typeof createStore>;

function storeFor(workspaceId: string) {
  const store = stores.get(workspaceId) ?? createStore(workspaceId);
  stores.set(workspaceId, store);
  return store;
}

const PendingSendsContext = createContext<PendingSendStore | null>(null);

export function PendingSendsProvider(props: { workspaceId: string | null; children: ReactNode }) {
  const { workspaceId } = props;
  const store = workspaceId === null ? null : storeFor(workspaceId);
  useLayoutEffect(() => {
    startSession();
    if (workspaceId !== null) storeFor(workspaceId);
    openWorkspace = workspaceId;
    for (const each of [...stores.values()]) each.reopen();
    changed();
  }, [workspaceId]);
  return (
    <PendingSendsContext.Provider value={store}>{props.children}</PendingSendsContext.Provider>
  );
}

export function usePendingSends(): PendingSendStore {
  const store = useContext(PendingSendsContext);
  if (!store) throw new Error("usePendingSends needs a PendingSendsProvider.");
  useSyncExternalStore(subscribeToPendingSends, () => version);
  return store;
}

export function usePendingSaved(listener: (saved: PendingSaved) => void): void {
  const store = useContext(PendingSendsContext);
  const latest = useRef(listener);
  latest.current = listener;
  useEffect(() => store?.onSaved((saved) => latest.current(saved)), [store]);
}

export function pendingSendsAtRisk() {
  return [...stores.values()].flatMap((store) => {
    const rows = store.rows();
    const hidden = rows.filter((row) => !store.visible(row));
    return [
      ...rows.filter(store.visible).map((row) => ({
        key: `chat-send:${row.id}`,
        label: row.body.split("\n")[0] ?? "",
        reason:
          row.state === "sending" || row.maySent
            ? chatWords.maySend
            : row.state === "failed"
              ? (row.reason ?? chatWords.notSent)
              : chatWords.notSent,
        settling:
          row.state === "sending" ||
          (row.state === "queued" && openWorkspace === store.workspaceId && issuing()),
        text: row.body,
        copyLabel: chatWords.copyMessage,
        discard: () => store.discard(row.id),
      })),
      ...(hidden.length === 0
        ? []
        : [
            {
              key: `chat-send-hidden:${store.workspaceId}`,
              label:
                hidden.length === 1
                  ? "1 message for another account"
                  : `${hidden.length} messages for another account`,
              reason: "Not sent.",
              settling: hidden.some((row) => row.state === "sending"),
              discard: () => hidden.forEach((row) => store.discard(row.id)),
            },
          ]),
    ];
  });
}

export function subscribeToPendingSends(listener: () => void): () => void {
  guardListeners.add(listener);
  return () => guardListeners.delete(listener);
}

export function pausePendingSends(next: boolean): void {
  paused = next;
  for (const store of stores.values()) store.pump();
  changed();
}

export const groupRows = (conversation: string, channelId: string) => (row: PendingSend) =>
  row.conversation === conversation ||
  (row.state === "failed" && row.start?.channelId === channelId);

const failedWords = (row: PendingSend) =>
  row.maySent ? `${chatWords.notSent} ${chatWords.maySend}` : (row.reason ?? chatWords.notSent);

export function PendingSendNotices(props: {
  onAgentWaitsForTrust?: (workspaceId: string) => void;
}) {
  const store = usePendingSends();
  const report = useContext(ShellErrorReporter);
  const clear = useContext(ShellNoticeClear);
  const filed = useRef(new Set<string>());
  usePendingSaved((saved) => {
    if (saved.waitsForTrust) props.onAgentWaitsForTrust?.(store.workspaceId);
    if (saved.failure)
      report?.({
        message: "Sent your message. dohc could not show it yet.",
        cause: saved.failure,
        retry: () =>
          store.reshow({
            id: saved.id,
            conversation: saved.conversation,
            threadId: saved.threadId,
          }),
        identity: `chat-send:${saved.id}`,
      });
  });
  useEffect(() => {
    const showing = new Set<string>();
    for (const row of store.rows()) {
      if (row.state !== "failed" || !store.visible(row)) continue;
      showing.add(row.id);
      if (filed.current.has(row.id)) continue;
      report?.({
        message: failedWords(row),
        quiet: announced.has(row.id),
        retry: () => store.retry(row.id),
        action: {
          label: chatWords.discard,
          run: () => store.discard(row.id),
          ends: true,
          afterRetry: true,
        },
        target: row.start ? { to: "chat-channel", channel: row.start.channelId } : row.target,
        identity: `chat-send:${row.id}`,
      });
      filed.current.add(row.id);
      announced.add(row.id);
    }
    for (const id of filed.current) {
      if (showing.has(id)) continue;
      clear?.(`chat-send:${id}`);
      filed.current.delete(id);
    }
  });
  return null;
}

export function PendingSendRows(props: {
  show: (row: PendingSend) => boolean;
  testIdPrefix: string;
  className?: string;
}) {
  const store = usePendingSends();
  const rows = store.rows().filter((row) => store.visible(row) && props.show(row));
  if (rows.length === 0) return null;
  return (
    <ul
      data-testid={`${props.testIdPrefix}-pending`}
      className={`flex flex-col gap-2 ${props.className ?? ""}`}
    >
      {rows.map((row) => (
        <PendingSendRow key={row.id} row={row} store={store} testIdPrefix={props.testIdPrefix} />
      ))}
    </ul>
  );
}

function PendingSendRow(props: {
  row: PendingSend;
  store: PendingSendStore;
  testIdPrefix: string;
}) {
  const { row, store } = props;
  const [discarding, setDiscarding] = useState(false);
  const held = row.state === "held";
  const unread = held && row.stamp === undefined && session.readFailed;
  const phase = usePendingPhase(held && !unread);
  const settles = row.state === "failed" || held;
  const status =
    row.state === "failed"
      ? failedWords(row)
      : unread
        ? "dohc could not check who is signed in."
        : held
          ? chatWords.waitingToSend
          : chatWords.sending;
  return (
    <li
      data-testid={`${props.testIdPrefix}-pending-row`}
      data-state={row.state}
      className="rounded-lg border border-line bg-panel-2 px-3 py-2 text-[13px]"
    >
      <p className="m-0 line-clamp-4 whitespace-pre-wrap break-words text-ink">{row.body}</p>
      <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-muted">
        {held && !unread ? (
          <PendingStateAt
            label={status}
            stalled="Your account is still changing."
            slow="Waiting for your account."
            phase={phase === "quiet" ? "shown" : phase}
          />
        ) : (
          <span role={row.state === "failed" ? "alert" : "status"} className="min-w-0 flex-1">
            {status}
          </span>
        )}
        {settles ? <CopyButton label={chatWords.copyMessage} getText={() => row.body} /> : null}
        {row.state === "failed" || unread ? (
          <SecondaryButton
            size="row"
            data-testid={`${props.testIdPrefix}-pending-retry`}
            onClick={() => store.retry(row.id)}
          >
            Try again
          </SecondaryButton>
        ) : null}
        {settles ? (
          <SecondaryButton
            size="row"
            data-testid={`${props.testIdPrefix}-pending-discard`}
            onClick={() => setDiscarding(true)}
          >
            {chatWords.discard}
          </SecondaryButton>
        ) : null}
      </div>
      {discarding ? (
        <ConfirmDialog
          title={chatWords.discardTitle}
          icon={Trash2}
          intent="danger"
          confirmLabel={chatWords.discard}
          onCancel={() => setDiscarding(false)}
          onConfirm={() => store.discard(row.id)}
          testId={`${props.testIdPrefix}-pending-discard-dialog`}
          cancelTestId={`${props.testIdPrefix}-pending-discard-cancel`}
          confirmTestId={`${props.testIdPrefix}-pending-discard-confirm`}
        >
          {row.maySent ? chatWords.maySend : chatWords.notSent}
        </ConfirmDialog>
      ) : null}
    </li>
  );
}
