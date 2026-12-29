import {
  createContext,
  useContext,
  type ReactNode,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { History as HistoryIcon, X } from "lucide-react";
import { z } from "zod";
import { joinComposerDraft, splitComposerDraft } from "@dohc/workspace-contracts/chat-draft";
import {
  CHAT_FILE_REFERENCES_MAX,
  type ChatMessageRecord,
  type ChatRunRecord,
} from "../../ipc/bridgeContract";
import {
  extractChatFileReferences,
  formatChatFileReferenceToken,
} from "@dohc/workspace-contracts/chat-mentions";
import {
  agentMentionCandidates,
  personalAgentMentionCandidates,
  forwardingAgents,
  listAgents,
  runnableAgents,
  type Agent,
} from "../../settings/userSettings";
import { bridge } from "../bridge";
import { collectionFile } from "../shell/findNoticeAutomation";
import { nextLinkNavigation } from "../MarkdownView";
import { basenameOf } from "../path";
import { refuseWidget } from "../reducedMotion";
import { useChatDispatchPaused } from "../useChatDispatchPaused";
import { AgentToolSymbol } from "../ui/KindGlyph";
import { CopyButton } from "../ui/CopyButton";

import { knownPersonalAgents, usePersonalAgents } from "../usePersonalAgents";
import { setPersonalAgents } from "../workbench/chosenColors";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

import { widgetSource } from "../../canvasLayout";
import { WorkReferences, useWorkReferenceLinks } from "../workbench/workReferences";
import { ChatLane } from "../workbench/ChatLane";
import type { ChatThreadReads } from "../workbench/chatThreadView";
import type { NeedsYouStore } from "./needsYou/NeedsYou";
import type { DecisionCard } from "@dohc/workspace-contracts/canvas";
import { trackRoomAnswer } from "./needsYou/trackRoomAnswer";
import { createChatFileAdder } from "../workbench/chatAttachments";
import {
  MAX_POLL_CHOICES,
  MAX_POLL_CHOICE_LENGTH,
  type ComposerPollDraft,
} from "../workbench/chatPoll";
import { withWorkLinks, type TextDraft } from "../workbench/textDraft";
import type { CanvasContext, Report } from "./types";
import { pageTitle, quoteExcerpt } from "./browserUrl";

import { PrivateAsk, type ReceivedQuestionCheck } from "./PrivateAsk";
import { RoomMark } from "./RoomMark";
import "./room.css";

const PersonalMentions = createContext<ReturnType<typeof personalAgentMentionCandidates>>([]);

// One cache subscription for every Room in this home. Settings refreshes the roster.
export function RoomAgents({
  workspaceId,
  children,
}: {
  workspaceId: string;
  children: ReactNode;
}) {
  const { state } = usePersonalAgents(workspaceId, false);
  const agents = useMemo(() => knownPersonalAgents(state), [state]);
  const mentions = useMemo(
    () => personalAgentMentionCandidates(agents ?? [], workspaceId),
    [agents, workspaceId],
  );
  useLayoutEffect(() => {
    setPersonalAgents(agents);
  }, [agents]);
  useLayoutEffect(() => () => setPersonalAgents(null), []);
  return <PersonalMentions.Provider value={mentions}>{children}</PersonalMentions.Provider>;
}

function read(key: string) {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function save(key: string, value: string, report: Report) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
    return true;
  } catch (error) {
    report("Could not save this draft on this device.", error);
    return false;
  }
}

// An import can finish while its room is closed, or after a new view of the room opened.
// An append from outside the Room needs its live text, even when storage is full.
const activeDrafts = new Map<string, { value: string; listeners: Set<() => void> }>();
const draftImports = new Map<string, number>();
export function roomDraft(key: string, report: Report, unsaved?: Map<string, string>): TextDraft {
  const latest = () => activeDrafts.get(key)?.value ?? unsaved?.get(key) ?? read(key);
  const changed = (value?: string) => {
    const active = activeDrafts.get(key);
    if (!active) return;
    if (value !== undefined) active.value = value;
    for (const listener of active.listeners) listener();
  };
  const count = () => draftImports.get(key) ?? 0;
  return {
    imports: {
      pending: () => draftImports.has(key),
      begin() {
        draftImports.set(key, count() + 1);
        if (count() === 1) changed();
        return () => {
          if (count() > 1) draftImports.set(key, count() - 1);
          else {
            draftImports.delete(key);
            changed();
          }
        };
      },
    },
    get: latest,
    set(value) {
      if (save(key, value, report)) unsaved?.delete(key);
      else unsaved?.set(key, value);
      changed(value);
    },
    subscribe(listener) {
      const active = activeDrafts.get(key) ?? { value: latest(), listeners: new Set<() => void>() };
      activeDrafts.set(key, active);
      active.listeners.add(listener);
      return () => {
        active.listeners.delete(listener);
        if (!active.listeners.size) activeDrafts.delete(key);
      };
    },
  };
}

// Adding an answer closes the thread. Hold only replies this device couldn't
// save, and only while their Room is open.
export function useRoomReplyDraft(scope: string, report: Report) {
  const unsaved = useMemo(() => new Map<string, string>(), [scope]);
  return useCallback(
    (id: string) => roomDraft(scope + ":reply:" + id, report, unsaved),
    [scope, report, unsaved],
  );
}

const Poll = z.object({
  choices: z.array(z.string().max(MAX_POLL_CHOICE_LENGTH)).max(MAX_POLL_CHOICES),
  open: z.boolean(),
});
function readPoll(key: string): ComposerPollDraft | null {
  try {
    return Poll.parse(JSON.parse(read(key)));
  } catch {
    return null;
  }
}

function AgentSymbol({ agent }: { agent?: Agent }) {
  const tool = agent?.launch && "tool" in agent.launch ? agent.launch.tool : agent?.thread?.tool;
  return <AgentToolSymbol tool={tool ?? "custom"} />;
}

const roomScope = (workspaceId: string, channel: CanvasContext["channel"]) =>
  "dohc:room:" + JSON.stringify([workspaceId, channel.wireId ?? channel.id]);

export const roomAnswers = ({
  workspaceId,
  channel,
  report,
}: Pick<CanvasContext, "workspaceId" | "channel" | "report">) =>
  roomDraft(roomScope(workspaceId, channel) + ":answers", report);
const noQuestions = () => () => {};
export function appendDrawingDraft(
  ctx: Pick<CanvasContext, "workspaceId" | "channel" | "report" | "open">,
  paths: string[],
) {
  const draft = roomDraft(roomScope(ctx.workspaceId, ctx.channel), ctx.report);
  const { text, files } = splitComposerDraft(draft.get());
  const next = joinComposerDraft(text, [
    ...files,
    ...paths.map((path) => ({ text: formatChatFileReferenceToken({ path }) })),
  ]);
  const count = extractChatFileReferences(next).length;
  if (count > CHAT_FILE_REFERENCES_MAX) {
    ctx.report(
      `This selection would bring your draft to ${count} files. Room allows ${CHAT_FILE_REFERENCES_MAX}. Remove files from the draft and try again.`,
    );
    return false;
  }
  draft.set(next);
  ctx.open({ kind: "room" });
  return true;
}

// Keep mentions and file links in quoted material inert.
const inert = (text: string) => text.replace(/@/g, "@\u2060");

function appendPrivateAnswer(draft: TextDraft, answer: string) {
  draft.set(withQuote(draft.get(), answer));
}

function withQuote(value: string, answer: string, suffix = "") {
  const { text, files } = splitComposerDraft(value);
  const block = inert(answer)
    .split(/\r\n?|\n|\u2028|\u2029/u)
    .map((line) => "> " + line)
    .join("\n");
  return joinComposerDraft((text ? text + "\n\n" + block : block) + suffix, files);
}

export function addAnswerToRoom(ctx: CanvasContext, answer: string) {
  appendPrivateAnswer(roomDraft(roomScope(ctx.workspaceId, ctx.channel), ctx.report), answer);
  ctx.open({ kind: "room" });
}

export function appendRoomDraft(
  ctx: Pick<CanvasContext, "workspaceId" | "channel" | "report" | "open">,
  excerpt: { url: string; title?: string; selectionText?: string },
) {
  const draft = roomDraft(roomScope(ctx.workspaceId, ctx.channel), ctx.report);
  const { text, files } = splitComposerDraft(draft.get());
  const title = inert(pageTitle(excerpt.title));
  const quote = inert(quoteExcerpt(excerpt.selectionText));
  const url = excerpt.url.replace(/@/g, "%40");
  // Keep the page's own title inside the quote too. Chat dispatch tells agents how to treat it.
  const block = [quote, "> " + (title ? title + " · " : "") + url].filter(Boolean).join("\n");
  draft.set(joinComposerDraft(text ? text + "\n\n" + block : block, files));
  ctx.open({ kind: "room" });
}

const agentChoice = (agent: Agent) =>
  agent.memory
    ? JSON.stringify([agent.id, agent.memory])
    : JSON.stringify([
        agent.id,
        agent.name,
        agent.launch && "tool" in agent.launch ? agent.launch.tool : null,
      ]);

function resolveChoiceAgentId(
  choice: string,
  settings: CanvasContext["settings"],
): string | undefined {
  if (!choice || !settings) return undefined;
  return listAgents(settings.settings).find(
    (agent) => agentChoice(agent) === choice || agent.id === choice,
  )?.id;
}

// Anyone else reading the Room, or not knowing, turns the owner's agent off there.
export const agentOff = (channel: CanvasContext["channel"]) =>
  channel.fileLinks?.kind === "shared" || channel.roomShared === true;

export const canLinkInRoom = (channel: CanvasContext["channel"]) =>
  channel.fileLinks?.kind === "any" && !agentOff(channel);

export function appendWorkToRoom(
  ctx: Pick<CanvasContext, "workspaceId" | "channel" | "report" | "open">,
  references: readonly string[],
  passage?: string,
) {
  if (!references.length || !canLinkInRoom(ctx.channel)) return;
  const draft = roomDraft(roomScope(ctx.workspaceId, ctx.channel), ctx.report);
  const value = draft.get();
  const linked = withWorkLinks(value, references);
  const next = passage ? withQuote(linked, passage, "\n\n") : linked;
  if (next !== value) draft.set(next);
  ctx.open({ kind: "room" });
}

/** Selected local agent id for this canvas's private Room, or undefined when none is chosen or shared. */
export function useRoomAgentId(
  workspaceId: string,
  channel: CanvasContext["channel"] | undefined,
  settings: CanvasContext["settings"] | undefined,
): string | undefined {
  const key = channel && !agentOff(channel) ? roomScope(workspaceId, channel) + ":agent" : null;
  // Earlier releases saved this app preference along with Room routing.
  // A one-message request in Room must never change future app requests.
  const choice = key ? read(key) : "";
  return useMemo(() => resolveChoiceAgentId(choice, settings ?? null), [choice, settings]);
}

// Both sides of a share ask through their own window. A read-only Room has no draft.
export function useRoomQuestion({
  workspaceId,
  folder,
  draft,
  roomShareId,
  questionCheck,
  setup,
  focusComposer,
}: {
  workspaceId: string;
  folder: string;
  draft: TextDraft | null;
  roomShareId?: string;
  questionCheck?: ReceivedQuestionCheck;
  setup?: () => void;
  focusComposer?: () => void;
}) {
  const scope = JSON.stringify([workspaceId, folder, roomShareId]);
  // Keep the live draft subscribed when Ask takes the composer's place.
  // Storage can be full and other views can still append attachments.
  useLayoutEffect(() => draft?.subscribe(() => {}), [draft]);
  const [ask, setAsk] = useState<{
    messageId: string;
    threadId: string;
    revealRoom: () => void;
    draft: TextDraft | null;
    scope: string;
  }>();
  if (ask && ask.scope !== scope) setAsk(undefined);
  const onAskAgent = useCallback(
    (message: Pick<ChatMessageRecord, "id" | "threadId">, revealRoom: () => void) => {
      setAsk({ messageId: message.id, threadId: message.threadId, revealRoom, draft, scope });
    },
    [draft, scope],
  );
  const close = useCallback(() => setAsk(undefined), []);
  // A new canvas selection belongs to the Room draft. Keep the private
  // question mounted so a running answer and unsent text both survive.
  const [paused, setPaused] = useState<typeof ask>();
  if (ask && focusComposer && paused !== ask) setPaused(ask);
  if (paused && !ask) setPaused(undefined);
  const parked = !!ask && paused === ask;
  const panel = ask && ask.scope === scope && (
    <PrivateAsk
      hidden={parked}
      source={{
        workspaceId,
        canvasFolder: folder,
        origin: { kind: "message", threadId: ask.threadId, messageId: ask.messageId },
      }}
      setup={
        setup &&
        (() => {
          close();
          setup();
        })
      }
      close={close}
      roomShareId={roomShareId}
      questionCheck={questionCheck}
      addToDraft={
        draft && draft === ask.draft
          ? (answer) => {
              appendPrivateAnswer(draft, answer);
              close();
              ask.revealRoom();
              focusComposer?.();
            }
          : undefined
      }
    />
  );
  return { onAskAgent, panel, parked, resume: () => setPaused(undefined) };
}

type RoomProps = {
  comparisons?: readonly DecisionCard[];
  compare?: (decision: DecisionCard["decision"], inRoom?: boolean) => void;
  ctx: CanvasContext;
  reads: ChatThreadReads;
  questionStore?: NeedsYouStore;
  focusComposer?: () => void;
  focusMessageId?: string;
  focusThreadId?: string;
  onFocusLanded?: (messageId: string) => void;
};
// The desk builds a new context and new handlers each time it renders. The
// Room renders again only when one of the context's fields changed, and its
// handlers call whichever the desk passed last.
export function CanvasRoom(props: RoomProps) {
  const scope = roomScope(props.ctx.workspaceId, props.ctx.channel);
  const held = useRef(props.ctx);
  if (!sameFields(held.current, props.ctx)) held.current = props.ctx;
  const latest = useRef(props);
  latest.current = props;
  const onFocusLanded = useCallback(
    (messageId: string) => latest.current.onFocusLanded?.(messageId),
    [],
  );
  return (
    <Room
      key={scope}
      scope={scope}
      ctx={held.current}
      reads={props.reads}
      questionStore={props.questionStore}
      comparisons={props.comparisons}
      compare={props.compare}
      focusComposer={props.focusComposer}
      focusMessageId={props.focusMessageId}
      focusThreadId={props.focusThreadId}
      onFocusLanded={props.onFocusLanded ? onFocusLanded : undefined}
    />
  );
}

function sameFields(a: CanvasContext, b: CanvasContext) {
  const keys = Object.keys(b) as (keyof CanvasContext)[];
  return keys.length === Object.keys(a).length && keys.every((key) => Object.is(a[key], b[key]));
}

const Room = memo(function Room({
  ctx,
  reads,
  questionStore,
  comparisons,
  compare,
  scope,
  focusComposer,
  focusMessageId,
  focusThreadId,
  onFocusLanded,
}: RoomProps & { scope: string }) {
  const { channel, workspaceId, folder, report, settings } = ctx;
  const room = useRef<HTMLDivElement>(null);
  const links = useWorkReferenceLinks(
    workspaceId,
    {
      isCollectionFolder(folder) {
        const path = collectionFile(folder);
        return ctx.files.some((entry) => entry.kind === "file" && entry.path === path);
      },
      open(target) {
        const source = widgetSource(target);
        if (source) ctx.open(source, undefined, "reference");
        else {
          refuseWidget(room.current);
          report("This link can't open as a widget. Choose an app, file, list or record.");
          return false;
        }
      },
      failed: (error, retry) => report("Could not open this link.", error, retry),
    },
    ctx.versionEpoch,
  );
  const [text] = useState(() => roomDraft(scope, report));
  const [answers] = useState(() => roomAnswers(ctx));
  const stack = questionStore?.stack;
  const pending = useSyncExternalStore(
    stack?.subscribe ?? noQuestions,
    () => stack?.view().pending,
  );
  const canCompare = useCallback(
    (message: ChatMessageRecord) =>
      !!pending?.some(
        (q) =>
          q.kind === "chat" &&
          !q.post &&
          q.channelId === channel.id &&
          q.threadId === message.threadId &&
          q.messageId === message.id,
      ),
    [pending, channel.id],
  );
  const replyDraft = useRoomReplyDraft(scope, report);
  const { undoAgentRun } = ctx;
  const undoRun = useMemo(
    () =>
      undoAgentRun &&
      ((run: ChatRunRecord, message: ChatMessageRecord) =>
        undoAgentRun({ agentRunId: run.runId, agentName: message.authorDisplayName })),
    [undoAgentRun],
  );
  const [poll, setPoll] = useState(() => readPoll(scope + ":poll"));
  // Old saved choices include automatic defaults. Only app widgets use that preference.
  const [choice, setChoice] = useState("");
  const paused = useChatDispatchPaused((error) =>
    report("Could not check if agents are paused.", error),
  );
  const agents = useMemo(() => (settings ? listAgents(settings.settings) : []), [settings]);
  const local = useMemo(() => (settings ? runnableAgents(settings.settings) : []), [settings]);
  // A thread hears only the workspaces dohc forwards to it. An agent that connects by itself reads its own.
  const reachable = useMemo(() => {
    const forwarded = new Set(
      settings ? forwardingAgents(settings.settings, workspaceId).map(({ id }) => id) : [],
    );
    return agents.filter((agent) => !agent.thread || forwarded.has(agent.id));
  }, [agents, settings, workspaceId]);
  const shared = agentOff(channel);
  const selected = shared ? undefined : local.find((agent) => agentChoice(agent) === choice);
  useLayoutEffect(() => {
    if (!selected) setChoice("");
  }, [selected]);
  const personal = useContext(PersonalMentions);
  const mentions = useMemo(
    () => (shared ? [] : [...agentMentionCandidates(reachable), ...personal]),
    [reachable, personal, shared],
  );
  const files = useMemo(
    () =>
      ctx.files
        .filter((entry) => entry.kind === "file" && !entry.path.endsWith("/canvas.dohc.json"))
        .map(({ path }) => ({ path, label: basenameOf(path).replace(/\.md$/i, "") })),
    [ctx.files],
  );
  const add = useMemo(
    () =>
      Object.assign(createChatFileAdder({ api: bridge, workspaceId, folder, report }), {
        into: folder,
        destination: `the “${ctx.title}” folder`,
      }),
    [workspaceId, folder, report, ctx.title],
  );
  const onPollChange = useCallback(
    (next: ComposerPollDraft | null) => {
      setPoll(next);
      save(scope + ":poll", next ? JSON.stringify(next) : "", report);
    },
    [scope, report],
  );
  const setup = !!settings && !agents.length && !settings.agentProblems?.length;
  const openAgents = () => ctx.openSettings(setup ? "add" : undefined);
  const question = useRoomQuestion({
    workspaceId,
    folder,
    draft: text,
    setup: openAgents,
    focusComposer,
  });
  // One identity, so the messages don't render again each time the Room does.
  const openWidget = ctx.open;
  const openPath = useCallback(
    (path: string, anchor?: string, expectedObjectId?: string) =>
      openWidget(
        { kind: "file", path, ...(expectedObjectId && { expectedObjectId }) },
        undefined,
        undefined,
        undefined,
        anchor ? { anchor, nonce: nextLinkNavigation() } : undefined,
      ),
    [openWidget],
  );
  const picker = selected && (
    <button
      className="cv-room-agent"
      type="button"
      aria-label={`Remove ${selected.name} from this message`}
      onClick={() => setChoice("")}
    >
      <AgentSymbol agent={selected} />
      <span className="truncate">{selected.name} will reply</span>
      <X size={13} />
    </button>
  );

  return (
    <div className="cv-room" data-canvas-room ref={room}>
      {shared && (
        <p className="cv-room-audience">Everyone invited to this canvas can read its history.</p>
      )}
      <WorkReferences.Provider value={links}>
        <ChatLane
          privateRoom={!shared}
          comparisons={comparisons}
          compare={shared ? undefined : compare}
          canCompare={canCompare}
          asking={!!question.panel && !question.parked}
          onAskAgent={
            question.parked
              ? undefined
              : (message, reveal) => {
                  setChoice("");
                  question.onAskAgent(message, reveal);
                }
          }
          room={{
            focusComposer,
            onLocalPost: () => setChoice(""),
            agentActions: shared
              ? []
              : local.map((agent) => ({
                  id: "ask-" + agent.id,
                  label: `Ask ${agent.name} in Room`,
                  icon: <AgentSymbol agent={agent} />,
                  description: "This message only. Can work across your workspace.",
                  onSelect: () => setChoice(agentChoice(agent)),
                })),
            title: ctx.title,
            canvasTitles: ctx.canvasTitles,
            picker,
            replyDraft,
            picture: <RoomMark />,
          }}
          notice={
            shared ? (
              <p className="cv-room-notice">
                Your agent is off because this canvas is shared or dohc can’t check who has access.
              </p>
            ) : undefined
          }
          workspaceId={workspaceId}
          channel={channel}
          reads={reads}
          // The lane hears the workspace's activity itself. The desk's revision
          // counts the same activity, and passing it read each message twice.
          revision={0}
          draft={{ text, answers, poll, onPollChange }}
          agents={agents}
          selectedAgent={selected}
          dispatchPaused={paused}
          mentionCandidates={mentions}
          fileCandidates={channel.fileLinks?.kind === "shared" ? [] : files}
          onAddFiles={channel.fileLinks?.kind === "shared" ? undefined : add}
          onOpenPath={openPath}
          onError={report}
          onAnswering={questionStore ? trackRoomAnswer(questionStore, ctx.notice) : undefined}
          onNotice={ctx.notice}
          onOpenAgentSettings={ctx.openSettings}
          {...(undoRun ? { onUndoRun: undoRun } : {})}
          focusMessageId={focusMessageId}
          focusThreadId={focusThreadId}
          onFocusLanded={onFocusLanded}
        />
      </WorkReferences.Provider>
      {question.parked && (
        <button type="button" className="cv-btn self-start mx-3 mb-2" onClick={question.resume}>
          Resume private question
        </button>
      )}
      {question.panel}
    </div>
  );
});

type EarlierProps = {
  workspaceId: string;
  report: Report;
  canvasTitles?: ReadonlyMap<string, string>;
  initialSource?: string;
  initialThread?: string;
  initialMessage?: string;
};

function useEarlier(workspaceId: string) {
  return useWorkspaceQuery(useWorkspaceSession(), {
    key: "earlier:" + workspaceId,
    load: () => bridge().listChatChannels({ workspaceId, localOnly: true }),
  });
}

// A home from before canvases can hold chats that no Room shows.
export function EarlierChatsButton({
  workspaceId,
  revision,
  open,
}: {
  workspaceId: string;
  revision: number;
  open: () => void;
}) {
  const { value, retry } = useEarlier(workspaceId);
  useEffect(() => {
    if (revision) void retry();
  }, [revision, retry]);
  if (!value?.fileThreads.length && !value?.channels.some((entry) => entry.threadCount > 0))
    return null;
  return (
    <button className="cv-btn" onClick={open}>
      <HistoryIcon size={15} />
      Earlier chats
    </button>
  );
}

export function EarlierChats(props: EarlierProps) {
  return (
    <History
      key={`${props.workspaceId}:${props.initialSource ?? ""}:${props.initialThread ?? ""}:${props.initialMessage ?? ""}`}
      {...props}
    />
  );
}

function History({
  workspaceId,
  canvasTitles,
  report,
  initialSource = "",
  initialThread = "",
  initialMessage,
}: EarlierProps) {
  const session = useWorkspaceSession();
  const [source, setSource] = useState(initialSource);
  const [thread, setThread] = useState(initialThread);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const listed = useEarlier(workspaceId);
  const channelId = source.startsWith("chat:") ? source.slice(5) : "";
  const threads = useWorkspaceQuery(session, {
    key: JSON.stringify([workspaceId, channelId]),
    manual: !channelId,
    load: async () => {
      const results = await Promise.all(
        (["chat", "posts"] as const).map((lane) =>
          bridge().listChannelThreads({ workspaceId, channelId, lane }),
        ),
      );
      return results
        .flatMap((entry) => entry.threads)
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    },
  });
  const threadId = source.startsWith("file:") ? source.slice(5) : thread;
  const history = useWorkspaceQuery(session, {
    key: JSON.stringify([workspaceId, threadId]),
    manual: !threadId,
    load: async () => {
      const { messages } = await bridge().listChatMessages({ workspaceId, threadId });
      const transcript = messages
        .map((message) =>
          [
            `${message.authorDisplayName} · ${new Date(message.createdAtMs).toLocaleString()}`,
            message.deletedAtMs === undefined ? message.body : "Message deleted",
          ].join("\n"),
        )
        .join("\n\n");
      return { messages, transcript };
    },
  });
  const targetMessage =
    initialMessage &&
    threadId === (initialSource.startsWith("file:") ? initialSource.slice(5) : initialThread)
      ? initialMessage
      : undefined;
  const targetFound =
    targetMessage !== undefined &&
    Boolean(history.value?.messages.some((message) => message.id === targetMessage));
  const targetMissing =
    targetMessage !== undefined && history.value !== undefined && !history.pending && !targetFound;
  useEffect(() => {
    if (!targetMessage || !targetFound || !transcriptRef.current) return;
    const row = Array.from(
      transcriptRef.current.querySelectorAll<HTMLElement>("[data-message-id]"),
    ).find((el) => el.dataset.messageId === targetMessage);
    if (!row) return;
    row.scrollIntoView?.({ block: "center" });
    row.focus?.();
  }, [targetMessage, targetFound]);
  const failure = [listed, threads, history].find((query) => query.error);
  const cause = failure?.error;
  const retry = failure?.retry;
  useEffect(() => {
    if (cause) report("Could not read this conversation.", cause, retry);
  }, [cause, report, retry]);
  return (
    <section className="cv-earlier">
      <select
        aria-label="Earlier conversations"
        value={source}
        onChange={(event) => {
          setSource(event.target.value);
          setThread("");
        }}
      >
        <option value="">Earlier conversations</option>
        {listed.value?.channels
          .filter((entry) => entry.threadCount > 0)
          .map((entry) => (
            <option key={entry.id} value={"chat:" + entry.id}>
              {(entry.folderPath && canvasTitles?.get(entry.folderPath)) || entry.name}
            </option>
          ))}
        {listed.value?.fileThreads.map((entry) => (
          <option key={entry.id} value={"file:" + entry.id}>
            {entry.path ?? entry.title}
          </option>
        ))}
      </select>
      {channelId && threads.value && (
        <select
          aria-label="Conversation"
          value={thread}
          onChange={(event) => setThread(event.target.value)}
        >
          <option value="">
            {threads.value.length ? "Choose a conversation" : "No conversations here"}
          </option>
          {threads.value.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.openingMessage?.bodySnippet ||
                entry.title ||
                new Date(entry.updatedAtMs).toLocaleString()}
            </option>
          ))}
        </select>
      )}
      {targetMissing ? (
        <p role="status" data-testid="earlier-chats-message-missing" className="text-xs text-muted">
          This message is no longer in this conversation.
        </p>
      ) : null}
      {history.value && (
        <>
          <div className="flex items-center justify-between">
            <span>Read only</span>
            <CopyButton getText={() => history.value?.transcript ?? null} label="Copy transcript" />
          </div>
          <div
            ref={transcriptRef}
            tabIndex={0}
            className="flex flex-col gap-3 overflow-auto whitespace-pre-wrap font-mono text-xs"
          >
            {history.value.messages.map((message) => {
              const highlighted = targetMessage === message.id;
              return (
                <article
                  key={message.id}
                  data-message-id={message.id}
                  data-highlighted={highlighted ? "true" : undefined}
                  tabIndex={highlighted ? -1 : undefined}
                  className={
                    highlighted
                      ? "rounded border border-accent bg-accent-soft px-2.5 py-2"
                      : undefined
                  }
                >
                  <div>
                    {message.authorDisplayName} · {new Date(message.createdAtMs).toLocaleString()}
                  </div>
                  <div>{message.deletedAtMs === undefined ? message.body : "Message deleted"}</div>
                </article>
              );
            })}
          </div>
        </>
      )}
      {failure ? (
        <button
          type="button"
          onClick={() => {
            void failure.retry();
          }}
        >
          Could not load. Try again
        </button>
      ) : (
        [listed, threads, history].some((q) => q.pending) && <span role="status">Loading…</span>
      )}
    </section>
  );
}
