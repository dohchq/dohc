import { useCallback, useEffect, useMemo, useState } from "react";
import {
  SquareTerminal,
  Asterisk,
  Aperture,
  Bot,
  ChevronDown,
  MessageCircle,
  Settings2,
} from "lucide-react";
import { z } from "zod";
import { agentMentionCandidates, listAgents, type Agent } from "../../settings/userSettings";
import { bridge } from "../bridge";
import { basenameOf } from "../path";
import { useChatDispatchPaused } from "../useChatDispatchPaused";
import { CopyButton } from "../ui/CopyButton";
import { Menu, MENU_SEPARATOR } from "../ui/Menu";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

import { ChatLane } from "../workbench/ChatLane";
import { createChatFileAdder } from "../workbench/chatAttachments";
import {
  MAX_POLL_CHOICES,
  MAX_POLL_CHOICE_LENGTH,
  type ComposerPollDraft,
} from "../workbench/chatPoll";
import type { TextDraft } from "../workbench/textDraft";
import type { CanvasContext, Report } from "./types";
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
  const Icon =
    tool === "codex"
      ? SquareTerminal
      : tool === "claude"
        ? Asterisk
        : tool === "t3-code"
          ? Aperture
          : Bot;
  return (
    <span data-agent-symbol={tool ?? "custom"}>
      <Icon size={15} strokeWidth={2.2} aria-hidden />
    </span>
  );
}

function RoomAgent(props: {
  agents: readonly Agent[];
  selected?: Agent;
  choose: (id: string) => void;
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
          onSelect: () => choose(agent.id),
        })),
        MENU_SEPARATOR,
        {
          id: "settings",
          label: agents.length ? "Agent settings" : "Set up an agent…",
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

export function CanvasRoom({ ctx }: { ctx: CanvasContext }) {
  const scope =
    "dohc:room:" + JSON.stringify([ctx.workspaceId, ctx.channel.wireId ?? ctx.channel.id]);
  return <Room key={scope} ctx={ctx} scope={scope} />;
}

function Room({ ctx, scope }: { ctx: CanvasContext; scope: string }) {
  const { channel, workspaceId, folder, report, settings } = ctx;
  const [text] = useState(() => roomDraft(scope, report));
  const replyDraft = useCallback(
    (id: string) => roomDraft(scope + ":reply:" + id, report),
    [scope, report],
  );
  const [poll, setPoll] = useState(() => readPoll(scope + ":poll"));
  const [agentId, setAgentId] = useState(() => read(scope + ":agent"));
  const paused = useChatDispatchPaused((error) =>
    report("Could not check if agents are paused.", error),
  );
  const agents = useMemo(() => (settings ? listAgents(settings.settings) : []), [settings]);
  const local = useMemo(() => agents.filter((agent) => agent.enabled && agent.launch), [agents]);
  const shared = channel.fileLinks?.kind === "shared";
  const selected = shared ? undefined : local.find((agent) => agent.id === agentId);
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
  const picker = shared ? null : (
    <RoomAgent
      agents={local}
      selected={selected}
      settings={ctx.openSettings}
      choose={(id) => {
        setAgentId(id);
        save(scope + ":agent", id, report);
      }}
    />
  );

  return (
    <div className="cv-room" data-canvas-room>
      <ChatLane
        room={{
          title: ctx.title,
          canvasTitles: ctx.canvasTitles,
          picker,
          replyDraft,
          picture: <span className="cv-room-mark" aria-hidden />,
        }}
        workspaceId={workspaceId}
        channel={channel}
        revision={ctx.revision}
        locked={false}
        draft={{ text, poll, onPollChange }}
        agents={agents}
        selectedAgent={selected}
        dispatchPaused={paused}
        mentionCandidates={mentions}
        fileCandidates={shared ? [] : files}
        onAddFiles={shared ? undefined : add}
        onOpenPath={(path) => ctx.open({ kind: "file", path })}
        onError={report}
        onNotice={ctx.notice}
        onOpenAgentSettings={ctx.openSettings}
        onAgentWaitsForTrust={(workspaceId) =>
          void bridge()
            .requestWorkspaceTrust({ workspaceId, automatic: true })
            .catch((error) => report("Could not open workspace trust settings.", error))
        }
      />
    </div>
  );
}

type EarlierProps = {
  workspaceId: string;
  report: Report;
  canvasTitles?: ReadonlyMap<string, string>;
};

export function EarlierChats(props: EarlierProps) {
  return <History key={props.workspaceId} {...props} />;
}

function History({ workspaceId, canvasTitles, report }: EarlierProps) {
  const session = useWorkspaceSession();
  const [source, setSource] = useState("");
  const [thread, setThread] = useState("");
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
      return messages
        .map((message) =>
          [
            `${message.authorDisplayName} · ${new Date(message.createdAtMs).toLocaleString()}`,
            message.deletedAtMs === undefined ? message.body : "Message deleted",
          ].join("\n"),
        )
        .join("\n\n");
    },
  });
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
      {history.value && (
        <>
          <div className="flex items-center justify-between">
            <span>Read only</span>
            <CopyButton getText={() => history.value ?? null} label="Copy transcript" />
          </div>
          <pre tabIndex={0}>{history.value}</pre>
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
