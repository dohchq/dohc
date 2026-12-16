import { useEffect, useId, useRef, useState } from "react";
import { MessagesSquare, Plus, Search } from "lucide-react";
import { AGENT_TOOLS, type ProfileTool } from "../../agents/agentToolCatalog";
import type { Agent } from "../../settings/userSettings";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { Overlay } from "../Overlay";
import { cornerTime } from "../relativeTime";
import { FieldError, PrimaryButton, RetryRow, SecondaryButton } from "../ui/controls";
import { PendingState } from "../ui/PendingState";
import { useRequestSequence } from "../useRequestSequence";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { THREAD_ROW, moveInRadioGroup, type T3CodeThreadChoice } from "./T3CodeThread";

// The thread an agent dohc starts continues in each workspace: a conversation
// in Claude Code, Codex, or OpenCode in the workspace's folder.

export type ToolThreadTool = ProfileTool;
export type ToolThreadChoice = T3CodeThreadChoice;

const SEARCH_REST_MS = 250;
const toolName = (tool: ToolThreadTool) => AGENT_TOOLS.find((entry) => entry.id === tool)!.name;

/** What continuing one thread means for the chats it answers. */
export function toolThreadNote(tool: ToolThreadTool): string {
  const name = toolName(tool);
  return `${name} saves each chat it answers here, including other people's messages, in its folder on this computer. What it reads in one chat, and what the conversation held before, can come up in the workspace's other chats. Close a conversation you pick in ${name} first, so only dohc continues it.`;
}

/**
 * The conversations a person can continue as this agent's thread in this
 * workspace: a new one, or one they started in the tool's own window here.
 */
export function ToolThreadPicker(props: {
  workspaceId: string;
  tool: ToolThreadTool;
  // Null picks New thread, and undefined nothing yet.
  picked: ToolThreadChoice | null | undefined;
  onPick: (thread: ToolThreadChoice | null) => void;
  newTitle: string;
  searchId: string;
}) {
  const { workspaceId, tool } = props;
  const [typed, setTyped] = useState("");
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const label = useId();
  useEffect(() => {
    const next = typed.trim();
    if (next === query) return;
    const timer = window.setTimeout(() => setQuery(next), SEARCH_REST_MS);
    return () => window.clearTimeout(timer);
  }, [typed, query]);
  const read = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify(["agent-tool-threads", tool, query]),
    load: () =>
      bridge().listAgentToolThreads({
        workspaceId,
        tool,
        ...(query ? { titleContains: query } : {}),
      }),
  });
  const name = toolName(tool);
  const row = (checked: boolean) =>
    `${THREAD_ROW} ${checked ? "bg-selected font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink"}`;
  return (
    <div className="flex flex-col gap-1.5">
      <span id={label} className="text-[12px] text-muted">
        Thread
      </span>
      <div className="relative">
        <Search
          size={14}
          aria-hidden
          className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-subtle"
        />
        <input
          id={props.searchId}
          type="search"
          data-testid="tool-thread-search"
          aria-label="Find a conversation by title"
          placeholder="Find a thread by title"
          value={typed}
          maxLength={200}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setTyped(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.preventDefault();
          }}
          className="h-8 w-full rounded-md border border-line bg-bg pl-8 pr-2.5 text-[13px] text-ink focus:border-ink"
        />
      </div>
      <div
        ref={list}
        role="radiogroup"
        aria-labelledby={label}
        data-testid="tool-threads"
        inert={typed.trim() !== query}
        onKeyDown={(event) => moveInRadioGroup(event, list.current)}
        className="flex max-h-44 flex-col overflow-y-auto rounded-lg border border-line bg-bg p-1"
      >
        <button
          type="button"
          role="radio"
          aria-checked={props.picked === null}
          data-testid="tool-thread-new"
          tabIndex={props.picked == null ? 0 : -1}
          onClick={() => props.onPick(null)}
          className={row(props.picked === null)}
        >
          <Plus size={14} aria-hidden className="shrink-0" />
          <span className="shrink-0">New thread</span>
          <span
            className="min-w-0 flex-1 truncate text-right text-[12px] font-normal text-subtle"
            title={props.newTitle}
          >
            {props.newTitle}
          </span>
        </button>
        {read.error !== null ? (
          <RetryRow testId="tool-threads-retry" onRetry={() => void read.retry()}>
            {ipcErrorMessage(read.error, `dohc could not list your ${name} conversations.`)}
          </RetryRow>
        ) : read.value === undefined ? (
          <PendingState
            testId="tool-threads-loading"
            label="Loading conversations…"
            className="px-2 py-2"
          />
        ) : read.value.threads.length === 0 ? (
          <p data-testid="tool-threads-empty" className="m-0 px-2 py-2 text-[12px] text-muted">
            {query
              ? `No conversations match "${query}".`
              : `No conversations you started in ${name} in this workspace's folder.`}
          </p>
        ) : (
          read.value.threads.map((thread) => {
            const checked = props.picked?.id === thread.id;
            const updated = Date.parse(thread.updatedAt);
            return (
              <button
                key={thread.id}
                type="button"
                role="radio"
                aria-checked={checked}
                data-testid="tool-thread"
                data-thread-id={thread.id}
                tabIndex={checked ? 0 : -1}
                onClick={() => props.onPick({ id: thread.id, title: thread.title })}
                className={row(checked)}
              >
                <span className="min-w-0 flex-1 truncate" title={thread.title}>
                  {thread.title}
                </span>
                {Number.isNaN(updated) ? null : (
                  <time
                    dateTime={thread.updatedAt}
                    className="shrink-0 text-[12px] font-normal text-subtle"
                  >
                    {cornerTime(updated)}
                  </time>
                )}
              </button>
            );
          })
        )}
      </div>
      {read.value?.limit ? (
        <p data-testid="tool-threads-limit" className="m-0 text-[12px] text-muted">
          dohc looked at your newest {read.value.limit} {name} conversations. Search by title to
          find an older one.
        </p>
      ) : null}
    </div>
  );
}

function ChangeToolThreadDialog(props: {
  workspaceId: string;
  agent: Agent;
  tool: ToolThreadTool;
  onClose: (changed: boolean) => void;
}) {
  const { workspaceId, agent, tool } = props;
  // Nothing is picked at first, so one click can't drop the current thread.
  const [thread, setThread] = useState<ToolThreadChoice | null | undefined>(undefined);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const changes = useRequestSequence([workspaceId, agent.id]);
  const id = useId();
  async function change() {
    if (busy || thread === undefined) return;
    const token = changes.next();
    setBusy(true);
    setFailure(null);
    try {
      await bridge().chooseAgentToolThread({
        workspaceId,
        agentId: agent.id,
        tool,
        threadId: thread?.id ?? null,
      });
    } catch (cause) {
      if (!changes.isCurrent(token)) return;
      setBusy(false);
      setFailure(ipcErrorMessage(cause, `dohc could not change ${agent.name}'s thread.`));
      return;
    }
    if (changes.isCurrent(token)) props.onClose(true);
  }
  return (
    <Overlay onClose={busy ? undefined : () => props.onClose(false)}>
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-body`}
        data-testid="tool-thread-change-dialog"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void change();
        }}
        className="dohc-elevated flex w-[480px] max-w-[calc(100vw-2rem)] flex-col gap-6 rounded-xl border border-line bg-panel p-6"
      >
        <div className="flex flex-col gap-1">
          <h2 id={`${id}-title`} className="m-0 text-base font-semibold text-ink wrap-anywhere">
            Change {agent.name}&apos;s thread
          </h2>
          <p id={`${id}-body`} className="m-0 text-[13px] text-muted">
            {`${agent.name} continues the thread you choose in this workspace. Its other workspaces keep theirs. You can pick its current conversation again later only if you started it in ${toolName(tool)}. ${toolThreadNote(tool)}`}
          </p>
        </div>
        <div inert={busy}>
          <ToolThreadPicker
            workspaceId={workspaceId}
            tool={tool}
            picked={thread}
            onPick={(next) => {
              setThread(next);
              setFailure(null);
            }}
            newTitle=""
            searchId={`${id}-search`}
          />
        </div>
        <div className="flex flex-col gap-3">
          {failure ? (
            <FieldError id={`${id}-failure`} testId="tool-thread-change-error">
              {failure}
            </FieldError>
          ) : null}
          <div className="flex justify-end gap-2">
            <SecondaryButton disabled={busy} onClick={() => props.onClose(false)}>
              Cancel
            </SecondaryButton>
            <PrimaryButton
              type="submit"
              data-testid="tool-thread-change-confirm"
              aria-describedby={failure ? `${id}-failure` : undefined}
              disabled={busy || thread === undefined}
            >
              {busy ? "Changing…" : "Change thread"}
            </PrimaryButton>
          </div>
        </div>
      </form>
    </Overlay>
  );
}

/** The Thread row of a Claude Code, Codex, or OpenCode agent's page, for the open workspace. */
export function ToolThreadRow(props: {
  workspaceId: string;
  agent: Agent;
  tool: ToolThreadTool;
  rowClass: string;
  valueClass: string;
  onError?: (message: string, cause?: unknown, retry?: () => Promise<void>) => void;
}) {
  const { workspaceId, agent, tool } = props;
  const read = useWorkspaceQuery(useWorkspaceSession(), {
    // The thread is kept under the agent's memory and, for Codex, its own flags.
    key: JSON.stringify(["agent-tool-thread", agent.id, agent.memory, agent.launch]),
    load: () => bridge().readAgentToolThread({ workspaceId, agentId: agent.id }),
  });
  const { error, retry } = read;
  const report = useRef(props.onError);
  report.current = props.onError;
  const value = read.value;
  const failure =
    error !== null
      ? ipcErrorMessage(error, "dohc could not read this agent's thread.")
      : value && "problem" in value
        ? value.problem
        : null;
  useEffect(() => {
    if (error !== null)
      report.current?.(
        ipcErrorMessage(error, "dohc could not read this agent's thread."),
        error,
        retry,
      );
  }, [error, retry]);
  const [changing, setChanging] = useState(false);
  return (
    <>
      <div data-testid="agent-page-thread" className={`${props.rowClass} flex-wrap`}>
        <span aria-hidden className="shrink-0 text-muted">
          <MessagesSquare size={14} />
        </span>
        <span className="shrink-0 text-[13px] text-ink">Thread</span>
        <span data-testid="agent-page-thread-title" className={props.valueClass}>
          {failure !== null ? (
            <span className="min-w-0 text-danger">{failure}</span>
          ) : value === undefined ? (
            <span className="text-muted">Reading…</span>
          ) : "title" in value ? (
            <span className="min-w-0 truncate text-ink" title={value.title}>
              {value.title}
            </span>
          ) : (
            <span>Starts with the next message</span>
          )}
          {error !== null ? (
            <SecondaryButton size="row" onClick={() => void retry()}>
              Try again
            </SecondaryButton>
          ) : null}
          <SecondaryButton
            size="row"
            data-testid="agent-page-thread-change"
            onClick={() => setChanging(true)}
          >
            Change thread
          </SecondaryButton>
        </span>
      </div>
      {changing ? (
        <ChangeToolThreadDialog
          workspaceId={workspaceId}
          agent={agent}
          tool={tool}
          onClose={(changed) => {
            setChanging(false);
            if (changed) void retry();
          }}
        />
      ) : null}
    </>
  );
}
