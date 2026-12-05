import { ExternalLink, Reply } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { AgentThreadLine } from "../../ipc/bridgeContract";
import { withErrorWords } from "../../ipc/errorWords";
import {
  forwardingAgents,
  type AgentWithThread,
  type DesktopUserSettings,
} from "../../settings/userSettings";
import { bridge } from "../bridge";
import { createAgentThreadLinesStore, type AgentThreadLinesStore } from "../shell/agentThreadLines";
import type { ReportShellFailure } from "../shell/useShellError";
import { formatClock, formatDayClock, sameChatDay } from "../time";
import { SecondaryButton } from "../ui/controls";
import { agentChatIdentity } from "./agentChat";
import { agentLinesScreenKey, showChat } from "./chatsOnScreen";
import { AgentThreadAnswerDialog } from "./AgentThreadAnswerDialog";
import { ChatAvatar, useAgentInk } from "./ChatAvatar";
import { Elapsed, WorkingDots } from "./ChatThreadPanel";

// The tool an agent's thread is in, as the person knows it.
const TOOL_NAMES: Record<AgentWithThread["thread"]["tool"], string> = { "t3-code": "T3 Code" };

/** What an agent's thread is doing with the last message forwarded from this chat. */
export function agentThreadLineWords(
  state: AgentThreadLine["state"],
  tool: string,
  threadWaiting = false,
): string {
  switch (state) {
    case "in-line":
      // In line while something in the thread waits on the person. Two sentences, so the second ends.
      return threadWaiting
        ? `Waiting in line. The thread is waiting for you in ${tool}.`
        : `Waiting in line in ${tool}`;
    case "working":
      return "Working";
    case "waiting-in-tool":
      return `Waiting for you in ${tool}`;
    case "silent":
      return "Finished without replying here";
  }
}

type Shown = {
  workspaceId: string;
  store: AgentThreadLinesStore;
  // The agents dohc forwards this workspace's messages to, in Settings' order.
  agents: readonly AgentWithThread[];
  open: (agent: AgentWithThread) => void;
};

const AgentThreadLinesContext = createContext<Shown | null>(null);

const listenToNothing = () => undefined;

// Holds one workspace's lines for every chat the shell shows, so a workspace
// reads them once however many chats are open. A workspace with no agent that
// has a thread reads nothing and listens to nothing.
export function AgentThreadLinesProvider(props: {
  workspaceId: string;
  ready: boolean;
  settings: DesktopUserSettings | null;
  report: ReportShellFailure;
  // Takes back a failure's notice once what it named has worked.
  clear: (identity: string) => void;
  children: ReactNode;
}) {
  const { workspaceId, ready, settings } = props;
  const report = useRef(props.report);
  report.current = props.report;
  const clear = useRef(props.clear);
  clear.current = props.clear;
  const currentWorkspace = useRef(workspaceId);
  currentWorkspace.current = workspaceId;

  const agents = useMemo(
    () => (settings ? forwardingAgents(settings, workspaceId) : []),
    [settings, workspaceId],
  );
  const forwards = ready && agents.length > 0;
  const store = useMemo(
    () =>
      forwards
        ? createAgentThreadLinesStore(workspaceId, (cause, retry) =>
            report.current({
              message: withErrorWords(
                "dohc could not read what your agents' threads are doing.",
                cause,
              ),
              cause,
              retry,
              identity: `agent-thread-lines:${workspaceId}`,
            }),
          )
        : null,
    [forwards, workspaceId],
  );
  // The lines are here before a chat opens, so its foot does not shift.
  useEffect(() => store?.subscribe(listenToNothing), [store]);

  // An answer that comes after the window left the workspace reports nothing
  // there. Main refuses a Try again from another workspace in its own words.
  const open = useCallback(
    (agent: AgentWithThread) => {
      const identity = `agent-thread-open:${workspaceId}:${agent.id}`;
      const isCurrent = () => currentWorkspace.current === workspaceId;
      const tryOpen = () => {
        if (!isCurrent()) return;
        void bridge()
          .openAgentThread({ workspaceId, agentId: agent.id })
          .then(
            () => {
              if (isCurrent()) clear.current(identity);
            },
            (cause: unknown) => {
              if (!isCurrent()) return;
              report.current({
                message: withErrorWords(
                  `dohc could not open ${agent.name}'s thread in ${TOOL_NAMES[agent.thread.tool]}.`,
                  cause,
                ),
                cause,
                retry: tryOpen,
                identity,
              });
            },
          );
      };
      tryOpen();
    },
    [workspaceId],
  );

  const shown = useMemo<Shown | null>(
    () => (store ? { workspaceId, store, agents, open } : null),
    [agents, open, store, workspaceId],
  );
  return (
    <AgentThreadLinesContext.Provider value={shown}>
      {props.children}
    </AgentThreadLinesContext.Provider>
  );
}

// At the foot of a chat, over its composer: one line for each agent whose
// thread holds a message forwarded from the chat threads on screen. A chat
// that shows several chat threads, as an agent's own chat shows its earlier
// posts, shows each agent's newest state.
export function AgentThreadLines(props: {
  workspaceId: string;
  chatThreadIds: readonly (string | null)[];
  className?: string;
}) {
  const shown = useContext(AgentThreadLinesContext);
  if (!shown || shown.workspaceId !== props.workspaceId) return null;
  // A window that changes workspaces starts over, which closes an open question.
  return (
    <Lines
      key={shown.workspaceId}
      shown={shown}
      chatThreadIds={props.chatThreadIds}
      className={props.className}
    />
  );
}

function Lines(props: {
  shown: Shown;
  chatThreadIds: readonly (string | null)[];
  className?: string | undefined;
}) {
  const { shown, chatThreadIds } = props;
  const all = useSyncExternalStore(shown.store.subscribe, shown.store.lines);
  const rows = useMemo(
    () =>
      shown.agents.flatMap((agent) => {
        let newest: AgentThreadLine | undefined;
        for (const line of all) {
          if (line.agentId !== agent.id || !chatThreadIds.includes(line.chatThreadId)) continue;
          if (!newest || line.forwardedAtMs > newest.forwardedAtMs) newest = line;
        }
        return newest ? [{ agent, line: newest }] : [];
      }),
    [all, chatThreadIds, shown.agents],
  );
  const lineChats = rows.map(({ line }) => line.chatThreadId).join("\n");
  const showLines = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      const hides = lineChats.split("\n").map((id) => showChat(agentLinesScreenKey(id), node));
      return () => hides.forEach((hide) => hide());
    },
    [lineChats],
  );
  // The question the person is answering here. Only its id is held: the
  // dialog reads the question and keeps it and the answer to itself. It stays
  // open when its line goes, so it can say what became of the question.
  const [answering, setAnswering] = useState<{
    agent: AgentWithThread;
    questionId: string;
  } | null>(null);
  return (
    <>
      {rows.length === 0 ? null : (
        <div
          ref={showLines}
          data-testid="agent-thread-lines"
          className={`flex flex-col ${props.className ?? ""}`}
        >
          {rows.map(({ agent, line }) => (
            <Line
              key={agent.id}
              agent={agent}
              line={line}
              onOpen={shown.open}
              onAnswer={(questionId) => setAnswering({ agent, questionId })}
            />
          ))}
        </div>
      )}
      {answering
        ? // On the page's body, as the chat's other dialogs are, so no pane clips it.
          createPortal(
            <AgentThreadAnswerDialog
              workspaceId={shown.workspaceId}
              agentId={answering.agent.id}
              agentName={answering.agent.name}
              tool={TOOL_NAMES[answering.agent.thread.tool]}
              requestId={answering.questionId}
              asked={all.some(
                (line) =>
                  line.agentId === answering.agent.id &&
                  line.questionId === answering.questionId &&
                  line.uncheckedSinceMs === undefined,
              )}
              onOpenInTool={() => shown.open(answering.agent)}
              onClose={() => setAnswering(null)}
            />,
            document.body,
          )
        : null}
    </>
  );
}

function Line(props: {
  agent: AgentWithThread;
  line: AgentThreadLine;
  onOpen: (agent: AgentWithThread) => void;
  onAnswer: (questionId: string) => void;
}) {
  const { agent, line } = props;
  const checkedAtMs = line.uncheckedSinceMs;
  const current = checkedAtMs === undefined;
  // Only a question can be answered here. An approval stays in the tool. A
  // message in line while the thread waits on a question offers that question too.
  const questionId = line.threadWaiting && current ? line.questionId : null;
  const { presentation } = agentChatIdentity({ agentId: agent.id, name: agent.name }, [agent]);
  const ink = useAgentInk(presentation);
  const tool = TOOL_NAMES[agent.thread.tool];
  return (
    <div
      data-testid="agent-thread-line"
      data-agent-id={agent.id}
      data-state={line.state}
      className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted"
    >
      <span className="flex min-w-0 items-center gap-2">
        <ChatAvatar presentation={presentation} name={agent.name} kind="agent" size="strip" />
        {/* The time sits outside the status, so a screen reader hears each state once.
            Narrow, the state's words give way before the agent's name. */}
        <span role="status" className="flex min-w-0 items-center gap-2">
          <span className={`min-w-0 truncate font-semibold ${ink}`}>{agent.name}</span>
          <span
            className={`min-w-12 shrink-[100] truncate ${line.threadWaiting && current ? "text-ink" : ""}`}
          >
            {current
              ? agentThreadLineWords(line.state, tool, line.threadWaiting)
              : `dohc cannot check ${tool}`}
          </span>
        </span>
        {current ? (
          <>
            {line.state === "working" ? <WorkingDots presentation={presentation} /> : null}
            <Elapsed key={line.sinceMs} sinceMs={line.sinceMs} testId="agent-thread-line-elapsed" />
          </>
        ) : (
          <span
            data-testid="agent-thread-line-checked"
            className="shrink-0 text-[12px] tabular-nums text-subtle"
          >
            {`Last checked ${
              sameChatDay(checkedAtMs, Date.now())
                ? formatClock(checkedAtMs)
                : formatDayClock(checkedAtMs)
            }`}
          </span>
        )}
      </span>
      {questionId === null ? null : (
        <SecondaryButton
          size="row"
          data-testid="agent-thread-answer"
          onClick={() => props.onAnswer(questionId)}
        >
          <Reply size={12} aria-hidden />
          Answer here
        </SecondaryButton>
      )}
      <SecondaryButton
        size="row"
        data-testid="agent-thread-open"
        onClick={() => props.onOpen(agent)}
      >
        <ExternalLink size={12} aria-hidden />
        {`Open in ${tool}`}
      </SecondaryButton>
    </div>
  );
}
