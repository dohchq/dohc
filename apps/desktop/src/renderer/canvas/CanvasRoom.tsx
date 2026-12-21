import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Bot, ChevronDown, FileText, FileUp, MessageCircle, Settings2, Table2 } from "lucide-react";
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
  listAgents,
  runnableAgents,
  type Agent,
} from "../../settings/userSettings";
import { bridge } from "../bridge";
import { nextLinkNavigation } from "../MarkdownView";
import { basenameOf } from "../path";
import { useChatDispatchPaused } from "../useChatDispatchPaused";
import { AgentToolSymbol } from "../ui/KindGlyph";
import { CopyButton } from "../ui/CopyButton";
import { Menu, MENU_SEPARATOR } from "../ui/Menu";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

import { widgetSource } from "../../canvasLayout";
import { WorkReferences, useWorkReferenceLinks } from "../workbench/workReferences";
import { ChatLane } from "../workbench/ChatLane";
import { createChatFileAdder } from "../workbench/chatAttachments";
import {
  MAX_POLL_CHOICES,
  MAX_POLL_CHOICE_LENGTH,
  type ComposerPollDraft,
} from "../workbench/chatPoll";
import type { TextDraft } from "../workbench/textDraft";
import type { CanvasContext, Report } from "./types";
import { pageTitle, quoteExcerpt } from "./browserUrl";
import { createMarkdown } from "./CanvasFooter";
import { importCanvasFiles } from "./canvasImport";
import { PrivateAsk } from "./PrivateAsk";
import "./room.css";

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
  } catch (error) {
    report("Could not save this draft on this device.", error);
  }
}

// An import can finish while its room is closed, or after a new view of the room opened.
const activeDrafts = new Map<string, Set<(value: string) => void>>();
function roomDraft(key: string, report: Report): TextDraft {
  let current = read(key);
  const subscribers = new Set<() => void>();
  const update = (value: string) => {
    current = value;
    for (const listener of subscribers) listener();
  };
  return {
    get: () => (subscribers.size ? current : read(key)),
    set(value) {
      save(key, value, report);
      for (const receive of activeDrafts.get(key) ?? []) receive(value);
    },
    subscribe(listener) {
      if (!subscribers.size) {
        current = read(key);
        const listeners = activeDrafts.get(key) ?? new Set();
        listeners.add(update);
        activeDrafts.set(key, listeners);
      }
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
        if (!subscribers.size) {
          const listeners = activeDrafts.get(key);
          listeners?.delete(update);
          if (!listeners?.size) activeDrafts.delete(key);
        }
      };
    },
  };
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
  const { text, files } = splitComposerDraft(draft.get());
  const block = inert(answer)
    .split(/\r\n?|\n|\u2028|\u2029/u)
    .map((line) => "> " + line)
    .join("\n");
  draft.set(joinComposerDraft(text ? text + "\n\n" + block : block, files));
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

// Only a newly created Room can await first setup. No key means no agent,
// including Rooms that predate automatic selection.
const awaitingSetup = ":setup";
const agentChoice = (agent: Agent) =>
  agent.memory
    ? JSON.stringify([agent.id, agent.memory])
    : JSON.stringify([
        agent.id,
        agent.name,
        agent.launch && "tool" in agent.launch ? agent.launch.tool : null,
      ]);

function initialChoice(settings: CanvasContext["settings"]) {
  if (!settings) return awaitingSetup;
  const runnable = runnableAgents(settings.settings)[0];
  if (runnable) return agentChoice(runnable);
  if (listAgents(settings.settings).length === 0 && !settings.agentProblems?.length)
    return awaitingSetup;
  return "";
}

const activeAgentChoices = new Map<string, Set<() => void>>();
function saveAgentChoice(key: string, value: string, report: Report) {
  save(key, value, report);
  for (const listener of activeAgentChoices.get(key) ?? []) listener();
}

function subscribeAgentChoice(key: string | null, listener: () => void) {
  if (!key) return () => {};
  const listeners = activeAgentChoices.get(key) ?? new Set();
  listeners.add(listener);
  activeAgentChoices.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) activeAgentChoices.delete(key);
  };
}

function resolveChoiceAgentId(
  choice: string,
  settings: CanvasContext["settings"],
): string | undefined {
  if (!choice || choice === awaitingSetup || !settings) return undefined;
  return listAgents(settings.settings).find(
    (agent) => agentChoice(agent) === choice || agent.id === choice,
  )?.id;
}

// Anyone else reading the Room, or not knowing, turns the owner's agent off there.
export const agentOff = (channel: CanvasContext["channel"]) =>
  channel.fileLinks?.kind === "shared" || channel.roomShared === true;

/** Selected local agent id for this canvas's private Room, or undefined when none is chosen or shared. */
export function useRoomAgentId(
  workspaceId: string,
  channel: CanvasContext["channel"] | undefined,
  settings: CanvasContext["settings"] | undefined,
): string | undefined {
  const key = channel && !agentOff(channel) ? roomScope(workspaceId, channel) + ":agent" : null;
  const choice = useSyncExternalStore(
    useCallback((listener) => subscribeAgentChoice(key, listener), [key]),
    () => (key ? read(key) : ""),
    () => "",
  );
  return useMemo(() => resolveChoiceAgentId(choice, settings ?? null), [choice, settings]);
}

export function initializeRoomAgent(
  workspaceId: string,
  channel: CanvasContext["channel"],
  settings: CanvasContext["settings"],
  report: Report,
  when: "creating" | "awaiting setup" = "creating",
) {
  if (agentOff(channel)) return;
  const key = roomScope(workspaceId, channel) + ":agent";
  const stored = read(key);
  if (when === "creating" ? stored !== "" : stored !== awaitingSetup) return;
  const next = initialChoice(settings);
  if (next !== stored) saveAgentChoice(key, next, report);
}

function RoomAgent(props: {
  agents: readonly Agent[];
  selected?: Agent;
  choose: (id: string) => void;
  setup: boolean;
  settings: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { selected, agents, choose } = props;
  return (
    <Menu
      label="Room agent"
      menuTestId="room-agents"
      topLayer
      width={252}
      open={open}
      onOpenChange={setOpen}
      align="start"
      items={[
        {
          id: "none",
          label: "No agent",
          description: agents.length ? "Only mentions and replies ask agents." : undefined,
          icon: <MessageCircle size={15} aria-hidden />,
          checked: !selected,
          onSelect: () => choose(""),
        },
        ...agents.map((agent) => ({
          id: "agent:" + agent.id,
          label: agent.name,
          checked: agent.id === selected?.id,
          icon: <AgentSymbol agent={agent} />,
          onSelect: () => choose(agentChoice(agent)),
        })),
        MENU_SEPARATOR,
        {
          id: "settings",
          label: props.setup ? "Set up an agent…" : "Agent settings",
          icon: <Settings2 size={15} aria-hidden />,
          onSelect: props.settings,
        },
      ]}
      trigger={(trigger) => (
        <button
          {...trigger}
          type="button"
          className="cv-room-agent"
          data-selected={!!selected}
          aria-label={`Room agent, ${selected?.name ?? "No agent"}`}
          title={
            selected
              ? `Every message asks ${selected.name}. This agent can work across your workspace.`
              : "Choose an agent"
          }
        >
          {selected ? <AgentSymbol agent={selected} /> : <Bot size={15} aria-hidden />}
          <span className="truncate">{selected?.name ?? "No agent"}</span>
          <ChevronDown size={12} aria-hidden />
        </button>
      )}
    >
      {agents.length > 0 && (
        <p className="border-t border-line px-2 py-1.5 text-xs text-muted">
          Your agent receives every message you send in this room and can work across this
          workspace.
        </p>
      )}
    </Menu>
  );
}

// Both sides of a share ask through their own window. A read-only Room has no draft.
function useRoomQuestion({
  workspaceId,
  folder,
  draft,
  setup,
  focusComposer,
}: {
  workspaceId: string;
  folder: string;
  draft: TextDraft | null;
  setup?: () => void;
  focusComposer?: () => void;
}) {
  const [ask, setAsk] = useState<{ messageId: string; threadId: string; revealRoom: () => void }>();
  const onAskAgent = useCallback(
    (message: Pick<ChatMessageRecord, "id" | "threadId">, revealRoom: () => void) => {
      setAsk({ messageId: message.id, threadId: message.threadId, revealRoom });
    },
    [],
  );
  const close = useCallback(() => setAsk(undefined), []);
  const panel = ask && (
    <PrivateAsk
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
      addToDraft={
        draft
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
  return { onAskAgent, panel };
}

type RoomProps = {
  ctx: CanvasContext;
  onNewList: () => void;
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
  const onNewList = useCallback(() => latest.current.onNewList(), []);
  const onFocusLanded = useCallback(
    (messageId: string) => latest.current.onFocusLanded?.(messageId),
    [],
  );
  return (
    <Room
      key={scope}
      scope={scope}
      ctx={held.current}
      onNewList={onNewList}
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
  onNewList,
  scope,
  focusComposer,
  focusMessageId,
  focusThreadId,
  onFocusLanded,
}: RoomProps & { scope: string }) {
  const { channel, workspaceId, folder, report, settings } = ctx;
  const links = useWorkReferenceLinks(workspaceId, {
    open(target) {
      const source = widgetSource(target);
      if (source) ctx.open(source, undefined, "reference");
      else {
        report("This link can't open as a widget. Choose an app, file or list.");
        return false;
      }
    },
    failed: (error, retry) => report("Could not open this link.", error, retry),
  });
  const [text] = useState(() => roomDraft(scope, report));
  const replyDraft = useCallback(
    (id: string) => roomDraft(scope + ":reply:" + id, report),
    [scope, report],
  );
  const { undoAgentRun } = ctx;
  const undoRun = useMemo(
    () =>
      undoAgentRun &&
      ((run: ChatRunRecord, message: ChatMessageRecord) =>
        undoAgentRun({ agentRunId: run.runId, agentName: message.authorDisplayName })),
    [undoAgentRun],
  );
  const [poll, setPoll] = useState(() => readPoll(scope + ":poll"));
  const [choice, setChoice] = useState(() => read(scope + ":agent"));
  const choose = useCallback(
    (value: string) => {
      setChoice(value);
      saveAgentChoice(scope + ":agent", value, report);
    },
    [scope, report],
  );
  const paused = useChatDispatchPaused((error) =>
    report("Could not check if agents are paused.", error),
  );
  const agents = useMemo(() => (settings ? listAgents(settings.settings) : []), [settings]);
  const local = useMemo(() => (settings ? runnableAgents(settings.settings) : []), [settings]);
  const shared = agentOff(channel);
  const awaiting = !shared && choice === awaitingSetup;
  useLayoutEffect(() => {
    if (!awaiting) return;
    const next = initialChoice(settings);
    if (next !== awaitingSetup) choose(next);
  }, [awaiting, settings, choose]);
  const selected = shared
    ? undefined
    : local.find((agent) => agentChoice(agent) === choice || agent.id === choice);
  const resolving = !shared && !!choice && !settings;
  const mentions = useMemo(() => (shared ? [] : agentMentionCandidates(local)), [local, shared]);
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
    draft: shared ? text : null,
    setup: openAgents,
    focusComposer,
  });
  // One identity, so the messages don't render again each time the Room does.
  const openWidget = ctx.open;
  const openPath = useCallback(
    (path: string, anchor?: string) =>
      openWidget(
        { kind: "file", path },
        undefined,
        undefined,
        undefined,
        anchor ? { anchor, nonce: nextLinkNavigation() } : undefined,
      ),
    [openWidget],
  );
  const picker = shared ? null : (
    <RoomAgent
      agents={local}
      selected={selected}
      setup={setup}
      settings={openAgents}
      choose={choose}
    />
  );

  return (
    <div className="cv-room" data-canvas-room>
      <WorkReferences.Provider value={links}>
        <ChatLane
          asking={!!question.panel}
          onAskAgent={question.onAskAgent}
          room={{
            focusComposer,
            resolving,
            onLocalPost: awaiting ? () => choose("") : undefined,
            title: ctx.title,
            canvasTitles: ctx.canvasTitles,
            picker,
            replyDraft,
            emptyAction: !shared && (
              <div className="cv-room-setup">
                <button
                  type="button"
                  onClick={(event) => {
                    // The new editor takes focus only if the person hasn't moved elsewhere.
                    event.currentTarget.blur();
                    void createMarkdown(ctx);
                  }}
                >
                  <FileText size={15} /> New note
                </button>
                <button type="button" onClick={onNewList}>
                  <Table2 size={15} /> New list
                </button>
                <button type="button" onClick={() => void importCanvasFiles(ctx)}>
                  <FileUp size={15} /> Import files
                </button>
              </div>
            ),
            picture: (
              <svg
                className="cv-room-mark"
                viewBox="0 0 36 28"
                aria-hidden
                shapeRendering="crispEdges"
              >
                <path fill="currentColor" d="M3 2h20v2h2v13h-2v2H11v2H9v2H7v2H5v-6H3v-2H1V4h2z" />
                <path fill="var(--cv-card)" d="M6 9h3v3H6zM12 9h3v3h-3zM18 9h3v3h-3z" />
                <path fill="var(--cv-card)" d="M15 13h19v12H15z" />
                <path
                  fill="var(--cv-reply)"
                  d="M19 14h14v2h2v7h-2v1h-1v4h-2v-2h-2v-2h-9v-1h-2v-7h2z"
                />
              </svg>
            ),
          }}
          notice={
            shared ? (
              <p className="cv-room-notice">
                Your agent is off in this Room while the canvas is shared, or while dohc can't check
                its sharing.
              </p>
            ) : // Once the person picks No agent or posts, only the Room agent menu offers setup.
            !shared && !local.length && (resolving || (awaiting && setup)) ? (
              <div className="cv-room-setup">
                {resolving ? (
                  <button type="button" onClick={() => choose("")}>
                    Continue without an agent
                  </button>
                ) : (
                  <button type="button" onClick={openAgents} data-setup="true">
                    <Bot size={15} aria-hidden />
                    Set up an agent
                  </button>
                )}
              </div>
            ) : undefined
          }
          workspaceId={workspaceId}
          channel={channel}
          // The lane hears the workspace's activity itself. The desk's revision
          // counts the same activity, and passing it read each message twice.
          revision={0}
          draft={{ text, poll, onPollChange }}
          agents={agents}
          selectedAgent={selected}
          dispatchPaused={paused}
          mentionCandidates={mentions}
          fileCandidates={channel.fileLinks?.kind === "shared" ? [] : files}
          onAddFiles={channel.fileLinks?.kind === "shared" ? undefined : add}
          onOpenPath={openPath}
          onError={report}
          onNotice={ctx.notice}
          onOpenAgentSettings={ctx.openSettings}
          {...(undoRun ? { onUndoRun: undoRun } : {})}
          focusMessageId={focusMessageId}
          focusThreadId={focusThreadId}
          onFocusLanded={onFocusLanded}
        />
      </WorkReferences.Provider>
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
  const listed = useWorkspaceQuery(session, {
    key: "earlier:" + workspaceId,
    load: () => bridge().listChatChannels({ workspaceId, localOnly: true }),
  });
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
