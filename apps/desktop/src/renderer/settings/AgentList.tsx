import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronRight,
  CircleAlert,
  Ear,
  FilePenLine,
  History,
  Link,
  Pause,
  Play,
  Plug,
  Plus,
  TriangleAlert,
  Workflow,
} from "lucide-react";
import {
  MAX_PREFERRED_NAME_LENGTH,
  preferredNameFromInput,
} from "@dohc/workspace-contracts/chat-identity-values";
import {
  AGENT_TOOLS,
  AGENTS_RESTRICTED_MESSAGE,
  launchProfile,
  supportsAgentProfile,
  type AgentToolsResult,
  type ProfileTool,
} from "../../agents/agentToolCatalog";
import type {
  ActorPresentation,
  McpConfigResult,
  PersonalAgentChange,
  PersonalAgentsAccount,
} from "../../ipc/bridgeContract";
import { withErrorWords } from "../../ipc/errorWords";
import {
  agentNameKey,
  agentNameTaken,
  automationAgent,
  DEFAULT_AGENT_ID,
  DEFAULT_USER_SETTINGS,
  newAgentDefaults,
  newAgentId,
  withAgent,
  type Agent,
  type AgentProblem,
  type AgentSettings,
  type DesktopUserSettings,
  type DesktopUserSettingsResult,
} from "../../settings/userSettings";
import type { AgentHue } from "@dohc/workspace-contracts/agent-hues";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { relativeTime } from "../relativeTime";
import { RestrictedAgentsBand } from "../RestrictedMode";
import type { ErrorDetailField } from "../shell/copyDetails";
import { EmptyState, IconButton, RetryRow, SecondaryButton } from "../ui/controls";
import { AgentGlyph } from "../ui/KindGlyph";
import { isComposingKey } from "../ui/keys";
import { PendingState } from "../ui/PendingState";
import { useAgentsListening } from "../useAgentsListening";
import { useChatDispatchPaused } from "../useChatDispatchPaused";
import { usePersonalAgents, type PersonalAgentsState } from "../usePersonalAgents";
import { useRequestSequence } from "../useRequestSequence";
import { ownPresentation } from "../workbench/actorPresentation";
import { ChatAvatar, useAgentInk } from "../workbench/ChatAvatar";
import {
  AddAgentSheet,
  type AgentLinkChoice,
  type NewAgent,
  type ToolTileState,
} from "./AddAgentSheet";
import { AgentPage, checkStatus, type AgentRunControl, type CheckState } from "./AgentPage";
import {
  agentLink,
  changePersonalAgent,
  NAME_TAKEN,
  PersonalAgentPage,
  personalEntries,
  personalNameProblem,
  syncsTo,
  type PersonalEntry,
} from "./PersonalAgentPage";
import {
  agentListRows,
  checkIdentity,
  placeBack,
  removeAgentWithUndo,
  rowId,
  type AgentListRow,
} from "./agentRemoval";
import { RemoveAgentDialog } from "./agentDialogs";
import { ArchivedAgents, archivedAgentChats, useAgentChats } from "./ArchivedAgents";
import { SettingRow, SettingsSection, SwitchControl } from "./SettingRow";
import { T3_CODE } from "./T3CodeThread";
import { archivedChatsFor } from "../../settings/archivedChats";
import { isPersonalAgentId } from "../workbench/chosenColors";

/** A problem sentence, with each key in backticks set in monospace. */
export function ProblemText(props: { text: string }) {
  return (
    <>
      {props.text.split("`").map((part, index) =>
        index % 2 === 1 ? (
          <code key={index} className="font-mono">
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </>
  );
}

// Why Check cannot run in this session, or null when it can. A session
// without a recorder can only refuse a check until dohc restarts.
export function runnerEngineNote(
  sharedView: boolean,
  sessionRecorderOn: boolean | undefined,
  restricted = false,
): string | null {
  // A received share and a joined workspace both have no recorder here.
  if (sharedView) return "Send test works only in a workspace you own.";
  if (restricted) return AGENTS_RESTRICTED_MESSAGE;
  return sessionRecorderOn === false
    ? "The workspace engine starts when dohc starts. Restart dohc to check an agent."
    : null;
}

const PAUSED_CHECK_REASON = "Agents are paused. Resume them, then try again.";

// Why a check from a closed panel can't start: main's trust and pause, read
// now. Main still refuses what else holds it back.
async function closedPanelBlock(workspaceId: string): Promise<string | null> {
  const [trust, pause] = await Promise.all([
    bridge()
      .readWorkspaceTrust({ workspaceId })
      .catch(() => null),
    bridge()
      .readChatDispatchPaused({})
      .catch(() => null),
  ]);
  if (trust?.trusted === false) return AGENTS_RESTRICTED_MESSAGE;
  return pause?.paused ? PAUSED_CHECK_REASON : null;
}

// A failed check reports only while the settings file lists its agent, so a
// Remove during the check, in this panel or a later one, leaves no notice.
// When the file can't be read, it reports.
async function stillListed(agentId: string): Promise<boolean> {
  try {
    const file = await bridge().getUserSettings();
    return (
      file.source === "recovered" ||
      Object.hasOwn(file.settings.agents, agentId) ||
      (file.agentProblems ?? []).some((problem) => problem.id === agentId)
    );
  } catch {
    return true;
  }
}

// The MCP config that runs dohc's MCP server as this agent you run.
function configSnippet(
  config: Extract<McpConfigResult, { command: string }>,
  agentId: string,
): string {
  return JSON.stringify(
    {
      mcpServers: {
        dohc: { command: config.command, args: [...config.args, "--agent-id", agentId] },
      },
    },
    null,
    2,
  );
}

function presentationFor(hue: AgentHue | undefined): ActorPresentation {
  return { group: "", hue: hue === undefined || hue === "olive" ? null : hue, self: false };
}

const ROW = "border-b border-line last:border-b-0";
const ROW_LINE = "flex items-center gap-3 px-4 py-3";
const STATE = "m-0 mt-0.5 flex items-center text-[12px]";

// Why an agent in the settings file can't take this name, or null when it
// can. `takenElsewhere` names your personal agents, which answer to the same @.
function localNameProblem(
  agents: DesktopUserSettings["agents"],
  agentId: string,
  takenElsewhere: (name: string) => boolean,
) {
  return (value: string): string | null => {
    try {
      const name = preferredNameFromInput(value);
      if (!name) return "Enter an agent name.";
      return agentNameTaken(agents, agentId, name) || takenElsewhere(name) ? NAME_TAKEN : null;
    } catch (cause) {
      return ipcErrorMessage(cause, "This name cannot be used.");
    }
  };
}

function AgentNameField(props: {
  agentId: string;
  name: string;
  maxLength?: number;
  problem: (value: string) => string | null;
  onSave: (name: string) => Promise<boolean>;
  onDone: () => void;
}) {
  const { problem } = props;
  const [draft, setDraft] = useState(props.name);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  // Escape leaves the name as it was, so the blur that follows saves nothing.
  const cancelled = useRef(false);
  useEffect(() => input.current?.select(), []);
  const save = async () => {
    if (cancelled.current) return;
    const found = problem(draft);
    setError(found);
    if (found) return;
    const name = draft.trim();
    if (name === props.name) return props.onDone();
    setSaving(true);
    // A save that fails says why in Notices and keeps the field open.
    const saved = await props.onSave(name);
    setSaving(false);
    if (saved) props.onDone();
  };
  return (
    <>
      <input
        ref={input}
        aria-label={`Name of ${props.name}`}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `agent-name-error-${props.agentId}` : undefined}
        data-testid="agent-name-input"
        data-unsaved={draft.trim() !== props.name ? true : undefined}
        data-edit-in-place
        value={draft}
        maxLength={props.maxLength}
        disabled={saving}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          const value = event.currentTarget.value;
          setDraft(value);
          setError(problem(value) === NAME_TAKEN ? NAME_TAKEN : null);
        }}
        onBlur={() => void save()}
        onKeyDown={(event) => {
          if (isComposingKey(event)) return;
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            cancelled.current = true;
            props.onDone();
          }
        }}
        className={`h-8 w-56 max-w-full rounded-md border bg-bg px-2.5 text-[14px] font-semibold text-ink ${error ? "border-danger" : "border-line focus:border-ink"}`}
      />
      {error ? (
        <p
          id={`agent-name-error-${props.agentId}`}
          role="alert"
          className={`${STATE} mt-1.5 gap-1 text-danger`}
        >
          <CircleAlert size={12} aria-hidden />
          {error}
        </p>
      ) : null}
    </>
  );
}

function AutomationChip(props: { hue: AgentHue | undefined }) {
  const ink = useAgentInk(presentationFor(props.hue));
  return (
    <span
      data-testid="agent-for-automations"
      className={`inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-current/14 pl-[5px] pr-[7px] text-[12px] font-medium ${ink}`}
    >
      <Workflow size={12} aria-hidden />
      For automations
    </span>
  );
}

// One agent in the list: who it is and where it stands. It opens the agent's page.
function AgentRow(props: {
  agent: Agent;
  listening: boolean;
  paused: boolean;
  checking: boolean;
  check: CheckState | undefined;
  marking: boolean;
  forAutomations: boolean;
  // One of your personal agents has this agent's name, so @ can't tell them apart.
  nameClash: boolean;
  // For an agent with a thread: dohc forwards the open workspace's messages to it.
  serves: boolean;
  onOpen: () => void;
}) {
  const { agent } = props;
  const launched = agent.launch !== undefined;
  // dohc forwards to this agent's own thread and never starts it.
  const forwarded = agent.thread !== undefined;
  // Only a switch turns an agent off, so only an agent with one dims.
  const off = (launched || forwarded) && !agent.enabled;
  // Under the name: what starts the agent, or the tool that holds its thread,
  // then where it stands. A check reports even when the agent is off.
  const launch = agent.launch;
  const toolId = launch && "tool" in launch ? launch.tool : null;
  const tool = forwarded
    ? T3_CODE
    : !launch
      ? null
      : toolId
        ? AGENT_TOOLS.find((entry) => entry.id === toolId)!.name
        : "Your command";
  // Pause all agents holds only the agents dohc starts, so it says nothing here.
  const status = forwarded ? (
    <span className="text-muted">
      {off ? "Off" : props.serves ? "On" : "Not in this workspace"}
    </span>
  ) : !launched ? (
    props.listening ? (
      <span className="inline-flex items-center gap-1 text-success">
        <Ear size={12} aria-hidden />
        Listening
      </span>
    ) : props.marking ? (
      <span className="inline-flex items-center gap-1 text-success">
        <History size={12} aria-hidden />
        Marking changes
      </span>
    ) : (
      <span className="inline-flex items-center gap-1 text-muted">
        <Plug size={12} aria-hidden />
        Through MCP
      </span>
    )
  ) : props.checking || props.check ? (
    checkStatus(props)
  ) : off ? (
    <span className="text-muted">Off</span>
  ) : props.paused ? (
    <span className="inline-flex items-center gap-1 text-muted">
      <Pause size={12} aria-hidden />
      Paused
    </span>
  ) : (
    <span className="text-muted">On</span>
  );
  return (
    <button
      type="button"
      data-testid="agent-row"
      data-agent-id={agent.id}
      aria-label={agent.name}
      onClick={props.onOpen}
      className={`${ROW} ${ROW_LINE} w-full text-left transition-colors first:rounded-t-lg last:rounded-b-lg hover:bg-hover`}
    >
      <ChatAvatar
        name={agent.name}
        kind="agent"
        presentation={presentationFor(agent.hue)}
        size="row"
        className={off ? "opacity-50" : undefined}
      />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={`min-w-0 truncate text-[13px] font-medium ${off ? "text-muted" : "text-ink"}`}
          >
            {agent.name}
          </span>
          {props.forAutomations ? <AutomationChip hue={agent.hue} /> : null}
        </span>
        {props.nameClash ? (
          <span data-testid="agent-problem" className={`${STATE} gap-1 text-warning`}>
            <TriangleAlert size={12} aria-hidden className="shrink-0" />
            {NAME_TAKEN}
          </span>
        ) : (
          <span data-testid="agent-state" className={`${STATE} gap-3`}>
            {tool ? <span className="text-muted">{tool}</span> : null}
            {status}
          </span>
        )}
      </span>
      <ChevronRight size={16} aria-hidden className="shrink-0 text-subtle" />
    </button>
  );
}

// One of your personal agents: it signed in through an agent link, and the
// server's host takes the place of a tool. A signed-out agent dims.
function PersonalAgentRow(props: { entry: PersonalEntry; onOpen: () => void }) {
  const { agent, account } = props.entry;
  const signedOut = agent.status === "signed_out";
  const dim = signedOut ? "opacity-50" : undefined;
  return (
    <button
      type="button"
      data-testid="agent-row"
      data-agent-id={agent.agentId}
      data-personal=""
      aria-label={agent.name}
      onClick={props.onOpen}
      className={`${ROW} ${ROW_LINE} w-full text-left transition-colors first:rounded-t-lg last:rounded-b-lg hover:bg-hover`}
    >
      <ChatAvatar
        name={agent.name}
        kind="agent"
        presentation={presentationFor(agent.hue)}
        size="row"
        className={dim}
      />
      <span className={`min-w-0 flex-1 ${dim ?? ""}`}>
        <span className="block min-w-0 truncate text-[13px] font-medium text-ink">
          {agent.name}
        </span>
        <span data-testid="agent-state" className={`${STATE} min-w-0 gap-3 text-muted`}>
          <span className="inline-flex shrink-0 items-center gap-1">
            <Link size={12} aria-hidden />
            Through agent link
          </span>
          <span className="min-w-0 truncate">{account.host}</span>
          <span className="shrink-0">
            {signedOut
              ? "Signed out"
              : agent.lastActionAtMs === null
                ? "Signed in"
                : `Active ${relativeTime(agent.lastActionAtMs)}`}
          </span>
        </span>
      </span>
      <ChevronRight size={16} aria-hidden className="shrink-0 text-subtle" />
    </button>
  );
}

// A report with an identity replaces the row of that identity in Notices.
type ReportError = (
  message: string,
  cause?: unknown,
  retry?: () => Promise<void>,
  details?: ReadonlyArray<ErrorDetailField>,
  identity?: string,
) => void;

// An account whose agents dohc could not list: the toast once, a Try again in
// the list while no roster is cached, and a later good read takes both back.
// The shell takes the toast's row back as its Try again starts, so a read
// that fails again reports again, in the same words too. A push from main
// reports only new words. `reported` holds the words Notices has for each
// account, and the list keeps it while one of its pages is open, so coming
// back to the list doesn't report the same failure again.
function AccountReadFailure(props: {
  account: PersonalAgentsAccount;
  reported: Map<string, string>;
  onReload: () => Promise<PersonalAgentsState>;
  onError?: ReportError;
  onClearError?: (identity: string) => void;
}) {
  const { accountKey, failure } = props.account;
  const report = useRef(props.onError);
  report.current = props.onError;
  const clear = useRef(props.onClearError);
  clear.current = props.onClearError;
  const reload = useRef(props.onReload);
  reload.current = props.onReload;
  // A failure reports once, whether a push or a Try again brings it first.
  const { reported } = props;
  useEffect(() => {
    const identity = `personal-agents:${accountKey}`;
    function tell(words: string) {
      reported.set(accountKey, words);
      report.current?.(words, undefined, retry, undefined, identity);
    }
    async function retry(): Promise<void> {
      reported.delete(accountKey);
      const after = await reload.current();
      const words =
        after.status === "ready"
          ? (after.accounts.find((entry) => entry.accountKey === accountKey)?.failure ?? null)
          : null;
      if (words !== null && words !== reported.get(accountKey)) tell(words);
    }
    if (failure === null) {
      reported.delete(accountKey);
      clear.current?.(identity);
    } else if (failure !== reported.get(accountKey)) tell(failure);
  }, [accountKey, failure, reported]);
  if (props.account.roster !== null || failure === null) return null;
  return (
    <div className="mt-2">
      <RetryRow testId="personal-agents-retry" onRetry={props.onReload}>
        dohc could not list your agents on {props.account.host}.
      </RetryRow>
    </div>
  );
}

const PERSONAL_READ_FAILED = "dohc could not read your personal agents.";

// The read of your personal agents failed before any account answered. A
// Try again on its toast that fails again reports again. `reported` says
// whether Notices holds this failure, and the list keeps it as
// AccountReadFailure's is kept.
function PersonalReadFailure(props: {
  state: PersonalAgentsState;
  reported: { current: boolean };
  onReload: () => Promise<PersonalAgentsState>;
  onError?: ReportError;
}) {
  const report = useRef(props.onError);
  report.current = props.onError;
  const reload = useRef(props.onReload);
  reload.current = props.onReload;
  const failed = props.state.status === "failed";
  // It reports once, whether the state or a Try again brings it first.
  const { reported } = props;
  useEffect(() => {
    function tell() {
      reported.current = true;
      report.current?.(PERSONAL_READ_FAILED, undefined, retry);
    }
    async function retry(): Promise<void> {
      reported.current = false;
      if ((await reload.current()).status === "failed" && !reported.current) tell();
    }
    if (!failed) reported.current = false;
    else if (!reported.current) tell();
  }, [failed, reported]);
  if (!failed) return null;
  return (
    <div className="mt-2">
      <RetryRow testId="personal-agents-retry" onRetry={props.onReload}>
        {PERSONAL_READ_FAILED}
      </RetryRow>
    </div>
  );
}

// Agent link on Add agent: the account this workspace syncs to, else the
// first account, with its link once the workspace syncs there.
function agentLinkChoice(
  state: PersonalAgentsState,
  workspaceId: string,
  workspaceName: string,
): AgentLinkChoice {
  if (state.status === "loading") return { status: "loading" };
  if (state.status === "failed") return { status: "failed" };
  const account =
    state.accounts.find((entry) => syncsTo(entry.roster, workspaceId)) ?? state.accounts[0];
  if (!account) return { status: "no-server" };
  if (account.roster === null)
    return account.failure === null ? { status: "loading" } : { status: "failed" };
  return {
    status: "ready",
    host: account.host,
    workspaceName,
    link: syncsTo(account.roster, workspaceId) ? agentLink(account, workspaceId) : null,
  };
}

// What Add agent says about a tool: Ready, Sign in first, Update first or
// Not found. Null while dohc looks, or when it could not look.
function toolTileState(tool: ProfileTool, tools: AgentToolsResult | null): ToolTileState | null {
  if (!tools) return null;
  const found = tools.tools.find((entry) => entry.tool === tool);
  if (!found?.executable || found.probe === "not-found") return { status: "not-found" };
  if (found.probe !== "detected" || !supportsAgentProfile(tool, found.version))
    return { status: "update" };
  return found.auth === "signed-out"
    ? { status: "sign-in" }
    : { status: "ready", executable: found.executable };
}

function BrokenAgentRow(props: { problem: AgentProblem; onOpenSettingsFile: () => void }) {
  const { problem } = props;
  const name = problem.name ?? problem.id;
  return (
    <div data-testid="agent-row-broken" data-agent-id={problem.id} className={`${ROW} ${ROW_LINE}`}>
      <ChatAvatar name={name} kind="agent" presentation={presentationFor(problem.hue)} size="row" />
      <div className="min-w-0 flex-1">
        <p className="m-0 truncate text-[13px] font-medium text-ink">{name}</p>
        <p data-testid="agent-problem" className={`${STATE} gap-1 text-warning`}>
          <TriangleAlert size={12} aria-hidden className="shrink-0" />
          <span className="min-w-0">
            <ProblemText text={problem.problem} />
          </span>
        </p>
      </div>
      <SecondaryButton
        onClick={props.onOpenSettingsFile}
        className="inline-flex shrink-0 items-center gap-1.5"
      >
        <FilePenLine size={14} aria-hidden />
        Open settings file
      </SecondaryButton>
    </div>
  );
}

type AddRequest = { add: true; onCancelFromRoom?: () => void };
export type AgentsOpen = { agentId: string } | AddRequest;
// Settings mounts the list again each time it comes back to Agents, with the
// same request, so each request is acted on once.
const openedRequests = new WeakSet<AgentsOpen>();

/**
 * Settings › Agents: every agent in the order the file lists them, with the
 * entries dohc could not use in their place. A row opens that agent's page.
 * Add agent opens one sheet for any agent. Pause holds every agent dohc
 * starts on this computer until Resume or quit.
 */
export function AgentList(props: {
  workspaceId: string;
  // A joined workspace's id on the relay. Its agent link names this id, not
  // the copy's own.
  membersWorkspaceId?: string;
  // What the open workspace goes by, for its agent link.
  workspaceName: string;
  settings: DesktopUserSettings;
  agentProblems?: readonly AgentProblem[];
  config: McpConfigResult | null;
  sharedView?: boolean;
  sessionRecorderOn: boolean | undefined;
  // The run that marks this workspace's changes as one agent's, absent where there is none to start.
  run?: AgentRunControl;
  // Answers with the settings main saved, or null when a failed save said why in Notices.
  onSave: (settings: DesktopUserSettings) => Promise<DesktopUserSettingsResult | null>;
  // Moves these entries to the front of the file; answers whether it saved.
  // A failed move says `failure` when given, with why.
  onOrder: (order: readonly string[], failure?: string) => Promise<boolean>;
  onOpenSettingsFile: () => void;
  // Workspace trust: false holds every agent back. null is still reading and holds nothing back.
  trust?: { trusted: boolean | null; asking: boolean; onTrust: () => void };
  // A report with an identity replaces the row of that identity in Notices.
  onError?: (
    message: string,
    cause?: unknown,
    retry?: () => Promise<void>,
    details?: ReadonlyArray<ErrorDetailField>,
    identity?: string,
  ) => void;
  // Takes back the toast and Notices row of this identity.
  onClearError?: (identity: string) => void;
  onNotice?: (message: string, undo?: () => void) => void;
  // The personal agent whose page opens once the roster answers, by id, such
  // as the one a sign-in notice names, or the Add agent sheet. The list shows
  // when the roster no longer holds the agent. Each request is a new object,
  // so the same one can be asked for again.
  openAgent?: AgentsOpen;
}) {
  const { workspaceId, settings, onSave, onOrder, onError, onClearError, onNotice } = props;
  const paused = useChatDispatchPaused((cause) =>
    onError?.(
      withErrorWords("dohc could not read whether agent replies are paused.", cause),
      cause,
    ),
  );
  const listening = useAgentsListening();
  // Opening Settings › Agents reads the relay again.
  const personal = usePersonalAgents(workspaceId, true);
  const linkWorkspaceId = props.membersWorkspaceId ?? workspaceId;
  // What the read failures below have told this workspace's Notices. It
  // outlives the list while a page is open.
  const reportedAccounts = useMemo(() => new Map<string, string>(), [workspaceId]);
  const reportedRead = useMemo(() => ({ current: false }), [workspaceId]);
  // While a page is open the failures aren't shown, so forget each one that
  // ended: a later failure in the same words is a new one.
  useEffect(() => {
    if (personal.state.status !== "ready") return;
    reportedRead.current = false;
    const failures = new Map(
      personal.state.accounts.map((account) => [account.accountKey, account.failure]),
    );
    for (const key of [...reportedAccounts.keys()])
      if ((failures.get(key) ?? null) === null) reportedAccounts.delete(key);
  }, [personal.state, reportedAccounts, reportedRead]);
  const entries = personal.state.status === "ready" ? personalEntries(personal.state.accounts) : [];
  // A personal agent answers to the same @ as an agent here, so neither takes the other's name.
  const personalKeys = new Set(entries.map((entry) => agentNameKey(entry.agent.name)));
  const takenByPersonal = (name: string) => personalKeys.has(agentNameKey(name));
  // The empty state waits until every account's agents are known.
  const personalKnown =
    personal.state.status === "ready" &&
    personal.state.accounts.every((account) => account.roster !== null);
  // Until each account's first roster answers or fails, a skeleton row holds
  // the personal agents' place. A read again keeps the rows it has instead.
  const personalLoading =
    personal.state.status === "loading" ||
    (personal.state.status === "ready" &&
      personal.state.accounts.some(
        (account) => account.roster === null && account.failure === null,
      )) ? (
      <PendingState
        label="Loading your agents…"
        testId="personal-agents-loading"
        className="px-4 py-4"
      />
    ) : null;
  const [checking, setChecking] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, CheckState>>({});
  // A check's answer belongs to the workspace that asked for it.
  const requests = useRequestSequence([workspaceId]);
  const [opened, setOpened] = useState<string | null>(null);
  useEffect(() => {
    setChecking(null);
    setChecks({});
  }, [workspaceId]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [sheet, setSheet] = useState<AddRequest | null>(null);
  const [adding, setAdding] = useState(false);
  // Why the sheet's last Add added nothing, shown in the sheet.
  const [addError, setAddError] = useState<string | null>(null);
  const submitting = useRef(false);
  const latestProps = useRef(props);
  latestProps.current = props;
  // Keep completed steps for a retry only while this sheet is open.
  const introduced = useRef(new Set<string>());
  useEffect(() => {
    submitting.current = false;
    setSheet(null);
    setAdding(false);
    setAddError(null);
  }, [workspaceId]);
  useEffect(() => {
    if (!sheet) {
      introduced.current.clear();
    }
  }, [sheet]);
  const [detection, setDetection] = useState<AgentToolsResult | "failed" | null>(null);
  const tools = detection === "failed" ? null : detection;
  const toolRequests = useRequestSequence([workspaceId]);
  const reportError = useRef(onError);
  reportError.current = onError;
  const detectTools = useCallback(async (): Promise<void> => {
    const token = toolRequests.next();
    setDetection(null);
    try {
      const found = await bridge().detectAgentTools({ workspaceId });
      if (toolRequests.isCurrent(token)) setDetection(found);
    } catch (cause) {
      if (!toolRequests.isCurrent(token)) return;
      setDetection("failed");
      reportError.current?.(
        ipcErrorMessage(cause, "dohc could not detect agent tools."),
        cause,
        detectTools,
      );
    }
  }, [toolRequests, workspaceId]);
  useEffect(() => {
    void detectTools();
  }, [detectTools]);

  const rows = agentListRows(settings, props.agentProblems);
  // Agents whose chat is archived here list under Archived, as in Chats,
  // with removed agents' chats that are still there. The chats are read again
  // when an agent leaves or a chat is archived, which can add to Archived.
  const agentChats = useAgentChats(
    workspaceId,
    JSON.stringify([Object.keys(settings.agents).sort(), archivedChatsFor(settings, workspaceId)]),
    onError,
  );
  const archivedChats = archivedAgentChats(workspaceId, settings, agentChats, (agentId) =>
    isPersonalAgentId(agentId)
      ? personalKnown
        ? entries.some((entry) => entry.agent.agentId === agentId)
        : null
      : (props.agentProblems ?? []).some((problem) => problem.id === agentId),
  );
  const listed = rows.filter(
    (row) => row.kind === "broken" || !archivedChats.archived.has(row.agent.id),
  );
  // The agent Remove asks about. A dialog opened in one workspace closes in the next.
  const [removing, setRemoving] = useState<{ workspaceId: string; agent: Agent } | null>(null);
  if (removing && removing.workspaceId !== workspaceId) setRemoving(null);
  const anyLaunch = rows.some((row) => row.kind === "agent" && row.agent.launch !== undefined);
  const automation = automationAgent(settings);
  const choosing =
    rows.filter((row) => row.kind === "agent" && row.agent.launch !== undefined).length > 1;
  const fileOrder = rows.map(rowId);
  const restricted = props.trust?.trusted === false;
  const asking = props.trust?.asking ?? false;
  const page =
    opened === null
      ? null
      : (rows.find(
          (row): row is Extract<AgentListRow, { kind: "agent" }> =>
            row.kind === "agent" && row.agent.id === opened,
        )?.agent ?? null);
  const personalPage =
    opened === null || page !== null
      ? null
      : (entries.find((entry) => entry.agent.agentId === opened) ?? null);

  // Opening a page focuses its back button; going back focuses the agent's row.
  const card = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const focusAfter = useRef<{ row: string } | "page" | "heading" | null>(null);
  useEffect(() => {
    const target = focusAfter.current;
    if (target === null) return;
    if (target === "page" || target === "heading") {
      focusAfter.current = null;
      (target === "page" ? back.current : heading.current)?.focus();
      return;
    }
    const id = CSS.escape(target.row);
    const element = card.current?.querySelector<HTMLElement>(
      `[data-testid="agent-row"][data-agent-id="${id}"], [data-testid="agent-row-archived"][data-agent-id="${id}"] > button`,
    );
    // A row for an agent just added waits for the settings that list it.
    if (!element && !Object.hasOwn(settings.agents, target.row)) return;
    focusAfter.current = null;
    (element ?? heading.current)?.focus();
  });
  const openPage = (id: string) => {
    focusAfter.current = "page";
    setOpened(id);
  };
  const closePage = () => {
    if (opened !== null) focusAfter.current = { row: opened };
    setRenaming(null);
    setOpened(null);
  };
  useEffect(() => {
    if (opened !== null && page === null && personalPage === null) {
      focusAfter.current = "heading";
      setOpened(null);
    }
  }, [opened, page, personalPage]);
  // The page asked for opens once the roster says whether it still holds
  // that agent, so it waits until every account has its agents or a failure.
  // When the roster doesn't hold it, the list shows, as after Remove.
  const [wanted, setWanted] = useState<string | null>(null);
  useEffect(() => {
    const open = props.openAgent;
    if (!open || openedRequests.has(open)) return;
    openedRequests.add(open);
    if ("agentId" in open) setWanted(open.agentId);
    else setSheet(open);
  }, [props.openAgent]);
  const localWanted =
    wanted !== null && rows.some((row) => row.kind === "agent" && row.agent.id === wanted);
  useEffect(() => {
    if (wanted === null) return;
    if (localWanted) {
      setWanted(null);
      focusAfter.current = "page";
      setRenaming((current) => (current === wanted ? current : null));
      setOpened(wanted);
      return;
    }
    if (personal.state.status === "loading") return;
    if (
      personal.state.status === "ready" &&
      personal.state.accounts.some((account) => account.roster === null && account.failure === null)
    )
      return;
    setWanted(null);
    const held =
      personal.state.status === "ready" &&
      personalEntries(personal.state.accounts).some((entry) => entry.agent.agentId === wanted);
    if (held) {
      focusAfter.current = "page";
      setRenaming((current) => (current === wanted ? current : null));
      setOpened(wanted);
      return;
    }
    setRenaming(null);
    setOpened((current) => {
      if (current !== null) focusAfter.current = "heading";
      return null;
    });
  }, [localWanted, personal.state, wanted]);

  // Set while main's dialog answers the band's Trust workspace. When it
  // answers, focus that was on the band goes to the page's Send test, or the
  // list's first agent, or the Agents heading when there is neither. It goes
  // back to Trust workspace when the person stayed in Restricted Mode.
  const trustPressed = useRef(false);
  useEffect(() => {
    if (!trustPressed.current || asking) return;
    trustPressed.current = false;
    const band = card.current?.querySelector(`[data-testid="restricted-agents-state"]`);
    const active = document.activeElement;
    if (active !== null && active !== document.body && !band?.contains(active)) return;
    (restricted
      ? card.current?.querySelector<HTMLElement>(`[data-testid="restricted-agents-state"] button`)
      : (card.current?.querySelector<HTMLElement>(
          `[data-testid="agent-check"]:not(:disabled), [data-testid="agent-row"]`,
        ) ?? heading.current)
    )?.focus();
  }, [asking, restricted]);
  const checkNote = runnerEngineNote(
    Boolean(props.sharedView),
    props.sessionRecorderOn,
    restricted,
  );
  // Why a check can't start now. Try again on a toast can come at such a time.
  const checkBlocked = useRef<string | null>(null);
  checkBlocked.current =
    checkNote ??
    (paused ? PAUSED_CHECK_REASON : null) ??
    (checking !== null ? "A check is already running. Try again when it finishes." : null);
  // A Try again kept in Notices can run after this panel closes. It doesn't
  // read the reason the panel can no longer update; it asks main instead.
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const config = props.config;

  // One row in Notices per agent's failed check, which its next pass takes back.
  // It reports after the panel closes too; only this panel's state waits on it being open.
  const check = useCallback(
    async (agent: Agent) => {
      const identity = checkIdentity(workspaceId, agent.id);
      const blocked = open.current ? checkBlocked.current : await closedPanelBlock(workspaceId);
      if (blocked !== null) {
        onError?.(
          `dohc could not check ${agent.name}.`,
          undefined,
          () => check(agent),
          [["Cause", blocked]],
          identity,
        );
        return;
      }
      const token = requests.current();
      const shows = () => open.current && requests.isCurrent(token);
      setChecking(agent.id);
      const started = performance.now();
      let next: CheckState;
      try {
        const result = await bridge().runnerSelfTest({ workspaceId, agentId: agent.id });
        if (result.ok) onClearError?.(identity);
        else if (await stillListed(agent.id)) {
          onError?.(
            result.unconfirmed
              ? `The agent ${agent.name} replied as Agent.`
              : `The agent ${agent.name} did not reply to the check.`,
            undefined,
            () => check(agent),
            [
              ["Cause", result.detail],
              ...(result.logPath ? [["Log", result.logPath] as const] : []),
            ],
            identity,
          );
        }
        next = result.ok
          ? {
              status: "replied",
              seconds: Math.max(1, Math.round((performance.now() - started) / 1000)),
            }
          : { status: "failed" };
      } catch (cause) {
        if (await stillListed(agent.id)) {
          onError?.(
            ipcErrorMessage(cause, `dohc could not check ${agent.name}.`),
            cause,
            () => check(agent),
            undefined,
            identity,
          );
        }
        next = { status: "failed" };
      }
      if (!shows()) return;
      setChecks((current) => ({ ...current, [agent.id]: next }));
      setChecking(null);
    },
    [onClearError, onError, requests, workspaceId],
  );

  // The ids an added agent can't take. An agent you run never takes the
  // default id, which Chats would set up as one dohc starts.
  const taken = [
    ...Object.keys(settings.agents),
    ...(props.agentProblems ?? []).map((problem) => problem.id),
  ];
  const idFor = (launched: boolean, base: string) =>
    newAgentId(launched ? taken : [...taken, DEFAULT_AGENT_ID], base);
  const newHue = newAgentDefaults(
    settings,
    settings.appearance.yourColor ?? ownPresentation.hue,
  ).hue;

  // A new agent dohc starts is checked at once when it is on; one you run has nothing to check.
  // An agent with a thread serves the workspace it was connected in.
  const add = async (fields: NewAgent) => {
    if (submitting.current) return;
    submitting.current = true;
    const id = idFor(fields.launch !== undefined, fields.idBase);
    const token = requests.current();
    setAddError(null);
    setAdding(true);
    const saveError = `dohc could not save ${fields.name}. Try adding the agent again.`;
    let failure = saveError;
    try {
      let thread = fields.thread;
      if (fields.startThread) {
        failure = "dohc could not start a thread in T3 Code.";
        const { onStarted, ...request } = fields.startThread;
        const { threadId } = await bridge().startT3CodeThread({ ...request, title: fields.name });
        if (!requests.isCurrent(token)) return;
        onStarted(threadId);
        thread = { tool: "t3-code", id: threadId };
      }
      const tool = fields.launch ? launchProfile(fields.launch)?.tool : undefined;
      if (tool && fields.memory) {
        failure = `dohc could not give ${fields.name} this thread.`;
        await bridge().chooseAgentToolThread({
          workspaceId,
          agentId: id,
          tool,
          memory: fields.memory,
          threadId: fields.toolThread ?? null,
        });
        if (!requests.isCurrent(token)) return;
      }
      if (thread) {
        const intro = { workspaceId, agentId: id, name: fields.name, threadId: thread.id };
        const key = JSON.stringify([fields.t3SignIn, intro]);
        if (!introduced.current.has(key)) {
          failure = `dohc could not connect ${fields.name} to its thread.`;
          await bridge().readyAgentThread(intro);
          if (!requests.isCurrent(token)) return;
          introduced.current.add(key);
        }
      }
      const latest = latestProps.current.settings;
      if (latest.agents[id]) {
        setAddError("Another agent was added during setup. Try again.");
        return;
      }
      const agent: AgentSettings = {
        ...newAgentDefaults(latest, latest.appearance.yourColor ?? ownPresentation.hue),
        name: fields.name,
        hue: fields.hue,
        enabled: fields.enabled,
        ...(fields.launch ? { launch: fields.launch } : {}),
        ...(fields.memory ? { memory: fields.memory } : {}),
        ...(thread ? { thread, workspaces: [workspaceId] } : {}),
      };
      failure = saveError;
      const saved = await latestProps.current.onSave({
        ...latest,
        agents: { ...latest.agents, [id]: agent },
      });
      if (!requests.isCurrent(token)) return;
      if (!saved) {
        setAddError(saveError);
        return;
      }
      setSheet(null);
      focusAfter.current = { row: id };
      if (agent.launch && agent.enabled && !paused && checkNote === null)
        void check({ id, ...agent });
    } catch (cause) {
      if (requests.isCurrent(token)) setAddError(ipcErrorMessage(cause, failure));
    } finally {
      if (requests.isCurrent(token)) {
        submitting.current = false;
        setAdding(false);
      }
    }
  };

  const neighbours = (id: string) => {
    const at = fileOrder.indexOf(id);
    return [fileOrder[at - 1], fileOrder[at + 1]] as const;
  };

  // Automations wake the first agent dohc can start, so this one moves to the
  // top. Undo moves only this agent back, in the order the file has then.
  const wakeForAutomations = async (agent: Agent) => {
    const [before, after] = neighbours(agent.id);
    if (!(await onOrder([agent.id]))) return;
    onNotice?.(
      `Automations now wake ${agent.name}.`,
      () =>
        void (async () => {
          let file: DesktopUserSettingsResult;
          try {
            file = await bridge().getUserSettings();
          } catch (cause) {
            onError?.(ipcErrorMessage(cause, `dohc could not move ${agent.name} back.`), cause);
            return;
          }
          const order = agentListRows(file.settings, file.agentProblems).map(rowId);
          if (!order.includes(agent.id)) {
            onError?.(`Undo did not move ${agent.name} because it is no longer in your settings.`);
            return;
          }
          // Unless it still wakes automations, it goes back behind the agent that does.
          const waking = automationAgent(file.settings)?.id;
          await onOrder(
            placeBack(order, agent.id, before, after, waking),
            `dohc could not move ${agent.name} back.`,
          );
        })(),
    );
  };

  const remove = async (agent: Agent) => {
    const removed = await removeAgentWithUndo({
      workspaceId,
      settings,
      agentProblems: props.agentProblems,
      agent,
      save: onSave,
      chatId: agentChats?.find((chat) => chat.agentId === agent.id)?.id,
      order: onOrder,
      onError,
      onClearError,
      onNotice,
    });
    if (!removed) return;
    setRenaming((current) => (current === agent.id ? null : current));
    // Its page or Archived row goes with it, and focus goes to the Agents heading.
    setOpened((current) => {
      if (current !== agent.id) return current;
      focusAfter.current = "heading";
      return null;
    });
    // From an Archived row the list may already show without it, with focus
    // returned to nothing or to the panel around the list.
    const active = document.activeElement;
    if (active === null || active.contains(card.current)) heading.current?.focus();
  };
  // Only removing the agent automations wake asks first. Undo covers the rest.
  const requestRemove = (agent: Agent) =>
    automation?.id === agent.id ? setRemoving({ workspaceId, agent }) : void remove(agent);

  const changePersonal = async (
    entry: PersonalEntry,
    next: PersonalAgentChange,
    what: string,
  ): Promise<boolean> => {
    const result = await changePersonalAgent(entry.account, entry.agent, next, what);
    // A reach change carries the roster revision it was made from, and once the
    // relay refuses that revision the same change fails again. Its Remove stays.
    if (!result.ok)
      onError?.(
        result.error,
        undefined,
        next.kind === "reach"
          ? undefined
          : async () => {
              await changePersonal(entry, next, what);
            },
      );
    return result.ok;
  };
  const removePersonal = async (entry: PersonalEntry) => {
    const { agent } = entry;
    if (!(await changePersonal(entry, { kind: "remove" }, `remove ${agent.name}`))) return;
    setRenaming((current) => (current === agent.agentId ? null : current));
    onNotice?.(
      `Removed ${agent.name}.`,
      () => void changePersonal(entry, { kind: "restore" }, `bring back ${agent.name}`),
    );
  };

  const setPaused = (next: boolean) => {
    void bridge()
      .setChatDispatchPaused({ paused: next })
      .catch((cause: unknown) =>
        onError?.(
          withErrorWords(
            next ? "dohc could not pause agent replies." : "dohc could not resume agent replies.",
            cause,
          ),
          cause,
        ),
      );
  };

  const mcpConfig = (agentId: string) =>
    config && !("unavailable" in config) ? configSnippet(config, agentId) : null;
  const mcpUnavailable = config && "unavailable" in config ? config.message : null;
  const activeRun = props.run?.activeRun ?? null;
  const restrictedBand =
    restricted && props.trust ? (
      <div className="mb-4 overflow-hidden rounded-lg border border-line">
        <RestrictedAgentsBand
          asking={asking}
          onTrust={() => {
            trustPressed.current = true;
            props.trust?.onTrust();
          }}
        />
      </div>
    ) : null;

  const removeDialog = removing ? (
    <RemoveAgentDialog
      agent={removing.agent}
      settings={settings}
      onCancel={() => setRemoving(null)}
      onConfirm={() => {
        setRemoving(null);
        void remove(removing.agent);
      }}
    />
  ) : null;

  if (page) {
    const agent = page;
    return (
      <section data-testid="agent-list" aria-labelledby="agents-title">
        <h3 ref={heading} tabIndex={-1} id="agents-title" className="sr-only">
          Agents
        </h3>
        <div ref={card}>
          {restrictedBand}
          <AgentPage
            agent={agent}
            agents={settings.agents}
            workspaceId={workspaceId}
            workspaceName={props.workspaceName}
            tools={tools}
            mcpConfig={mcpConfig(agent.id)}
            mcpUnavailable={mcpUnavailable}
            listening={listening.has(agent.id)}
            paused={paused}
            checking={checking === agent.id}
            check={checks[agent.id]}
            // One check at a time: main runs one runner per workspace.
            canCheck={!paused && checking === null && checkNote === null}
            checkReason={checkNote ?? (paused ? PAUSED_CHECK_REASON : null)}
            // The band already says why in Restricted Mode.
            checkNote={restricted ? null : (checkNote ?? (paused ? PAUSED_CHECK_REASON : null))}
            agentName={(id) => settings.agents[id]?.name ?? "another agent"}
            run={props.run}
            nameField={
              renaming === agent.id ? (
                <AgentNameField
                  agentId={agent.id}
                  name={agent.name}
                  maxLength={MAX_PREFERRED_NAME_LENGTH}
                  problem={localNameProblem(settings.agents, agent.id, takenByPersonal)}
                  onSave={async (name) =>
                    (await onSave(
                      withAgent(settings, agent.id, (current) => ({ ...current, name })),
                    )) !== null
                  }
                  onDone={() => setRenaming((current) => (current === agent.id ? null : current))}
                />
              ) : null
            }
            automationChip={
              choosing && automation?.id === agent.id ? <AutomationChip hue={agent.hue} /> : null
            }
            {...(agent.launch && automation?.id !== agent.id
              ? { onUseForAutomations: () => void wakeForAutomations(agent) }
              : {})}
            onRename={() => setRenaming(agent.id)}
            onRemove={() => requestRemove(agent)}
            onCheck={() => void check(agent)}
            onChange={(change) => void onSave(withAgent(settings, agent.id, change))}
            onError={(message, cause, retry) => onError?.(message, cause, retry)}
            onBack={closePage}
            backRef={back}
          />
        </div>
        {removeDialog}
      </section>
    );
  }

  if (personalPage) {
    const { agent } = personalPage;
    // Its name can't be one an agent here or another personal agent has.
    const takenByOthers = (name: string) =>
      agentNameTaken(settings.agents, "", name) ||
      entries.some(
        (entry) =>
          entry.agent.agentId !== agent.agentId &&
          agentNameKey(entry.agent.name) === agentNameKey(name),
      );
    return (
      <section data-testid="agent-list" aria-labelledby="agents-title">
        <h3 ref={heading} tabIndex={-1} id="agents-title" className="sr-only">
          Agents
        </h3>
        <div ref={card}>
          {/* Each agent gets a page of its own. A notice that opens another agent closes this one's sheets and menu, and their answers stay off the new page. */}
          <PersonalAgentPage
            key={`${personalPage.account.accountKey}:${agent.agentId}`}
            entry={personalPage}
            workspaceId={linkWorkspaceId}
            nameField={
              renaming === agent.agentId ? (
                <AgentNameField
                  agentId={agent.agentId}
                  name={agent.name}
                  problem={(value) => personalNameProblem(value, takenByOthers)}
                  onSave={(name) =>
                    changePersonal(personalPage, { kind: "name", name }, `rename ${agent.name}`)
                  }
                  onDone={() =>
                    setRenaming((current) => (current === agent.agentId ? null : current))
                  }
                />
              ) : null
            }
            onRename={() => setRenaming(agent.agentId)}
            onRemove={() => void removePersonal(personalPage)}
            onChange={(next, what) => changePersonal(personalPage, next, what)}
            onError={(message) => onError?.(message)}
            onBack={closePage}
            backRef={back}
          />
        </div>
      </section>
    );
  }

  const none = rows.length === 0 && entries.length === 0;
  const addAgent = (
    <SecondaryButton
      data-testid="agent-add"
      disabled={adding}
      onClick={() => setSheet({ add: true })}
      className="inline-flex shrink-0 items-center gap-1.5"
    >
      <Plus size={14} aria-hidden />
      Add agent
    </SecondaryButton>
  );
  return (
    <section data-testid="agent-list" aria-labelledby="agents-title">
      {/* The title sits where every Settings page title sits. */}
      <div className="-mt-1 mb-5 flex min-h-8 items-center gap-2">
        <h3
          ref={heading}
          tabIndex={-1}
          id="agents-title"
          className="m-0 mr-auto text-base font-semibold text-ink"
        >
          Agents
        </h3>
        {anyLaunch ? (
          <IconButton
            data-testid="agents-pause"
            aria-label={paused ? "Resume agents" : "Pause all agents"}
            aria-pressed={paused}
            title={paused ? "Resume agents" : "Pause all agents"}
            onClick={() => setPaused(!paused)}
            className="size-8"
          >
            {paused ? <Play size={15} aria-hidden /> : <Pause size={15} aria-hidden />}
          </IconButton>
        ) : null}
        {none && personalKnown ? null : addAgent}
      </div>
      <div ref={card}>
        {restrictedBand}
        {paused && anyLaunch ? (
          <p
            data-testid="agents-paused"
            className="m-0 mb-3 flex items-center gap-1.5 text-[12px] text-muted"
          >
            <Pause size={13} aria-hidden />
            Paused until you resume or quit dohc.
          </p>
        ) : null}
        {none ? (
          personalKnown ? (
            <div className="py-12">
              <EmptyState
                data-testid="agents-empty"
                icon={AgentGlyph}
                title="Add an agent to help with a list or build an app."
              >
                {addAgent}
              </EmptyState>
            </div>
          ) : (
            personalLoading
          )
        ) : listed.length === 0 && entries.length === 0 ? (
          personalLoading
        ) : (
          <div data-testid="agents" className="rounded-lg border border-line bg-panel">
            {listed.map((row) =>
              row.kind === "broken" ? (
                <BrokenAgentRow
                  key={`broken:${row.problem.id}`}
                  problem={row.problem}
                  onOpenSettingsFile={props.onOpenSettingsFile}
                />
              ) : (
                <AgentRow
                  key={row.agent.id}
                  agent={row.agent}
                  listening={listening.has(row.agent.id)}
                  paused={paused}
                  checking={checking === row.agent.id}
                  check={checks[row.agent.id]}
                  marking={activeRun?.agentId === row.agent.id}
                  forAutomations={choosing && automation?.id === row.agent.id}
                  nameClash={takenByPersonal(row.agent.name)}
                  serves={row.agent.workspaces?.includes(workspaceId) ?? false}
                  onOpen={() => openPage(row.agent.id)}
                />
              ),
            )}
            {entries.map((entry) => (
              <PersonalAgentRow
                key={entry.agent.agentId}
                entry={entry}
                onOpen={() => openPage(entry.agent.agentId)}
              />
            ))}
            {personalLoading}
          </div>
        )}
        <ArchivedAgents
          workspaceId={workspaceId}
          agents={rows.flatMap((row) => {
            const chat =
              row.kind === "agent" ? archivedChats.archived.get(row.agent.id) : undefined;
            return row.kind === "agent" && chat ? [{ agent: row.agent, chat }] : [];
          })}
          removed={archivedChats.removed}
          onOpen={openPage}
          onRemove={requestRemove}
          onError={(message, cause, retry) => onError?.(message, cause, retry)}
          onNotice={onNotice}
        />
        <PersonalReadFailure
          state={personal.state}
          reported={reportedRead}
          onReload={personal.reload}
          onError={onError}
        />
        {personal.state.status === "ready"
          ? personal.state.accounts.map((account) => (
              <AccountReadFailure
                key={account.accountKey}
                account={account}
                reported={reportedAccounts}
                onReload={personal.reload}
                onError={onError}
                onClearError={onClearError}
              />
            ))
          : null}
        {/* The note says why Send test is off, so it waits for an agent to test. */}
        {checkNote && !restricted && listed.length > 0 ? (
          <p data-testid="agents-check-note" className="m-0 mt-2 text-[12px] text-muted">
            {checkNote}
          </p>
        ) : null}
        {/* A run for an agent this list doesn't show still needs a way to stop it. */}
        {activeRun &&
        !rows.some((entry) => entry.kind === "agent" && entry.agent.id === activeRun.agentId) ? (
          <div
            data-testid="agent-run-unlisted"
            className="mt-3 flex items-center gap-3 text-[12px] text-muted"
          >
            <span className="min-w-0">
              An active run is recording this workspace's changes under another agent.
            </span>
            <SecondaryButton
              data-testid="mcp-enable-toggle"
              size="row"
              disabled={props.run?.busy}
              onClick={() => props.run?.onToggle(activeRun.agentId)}
              className="ml-auto shrink-0"
            >
              Stop run
            </SecondaryButton>
          </div>
        ) : null}
        <div className="mt-8">
          <SettingsSection title="Direct messages">
            <SettingRow
              title="Allow CLI and MCP direct messages"
              description="Lets local CLI commands and MCP servers on this computer read and send your direct messages while no workspace agent run started by dohc is active. Any program running under your computer account can use the local socket while this is on."
              modified={
                settings.allowDirectMessageTools !== DEFAULT_USER_SETTINGS.allowDirectMessageTools
              }
              onReset={() =>
                void props.onSave({
                  ...settings,
                  allowDirectMessageTools: DEFAULT_USER_SETTINGS.allowDirectMessageTools,
                })
              }
              testId="settings-row-allow-direct-message-tools"
            >
              <SwitchControl
                label="Allow CLI and MCP direct messages"
                checked={settings.allowDirectMessageTools}
                onChange={(allowDirectMessageTools) =>
                  void props.onSave({ ...settings, allowDirectMessageTools })
                }
              />
            </SettingRow>
          </SettingsSection>
        </div>
      </div>
      {sheet ? (
        <AddAgentSheet
          workspaceId={workspaceId}
          agents={settings.agents}
          toolState={(tool) => toolTileState(tool, tools)}
          detectionFailed={detection === "failed"}
          hue={newHue}
          mcpConfig={mcpConfig}
          mcpUnavailable={mcpUnavailable}
          mcpAgentId={idFor(false, "agent")}
          agentLink={agentLinkChoice(personal.state, linkWorkspaceId, props.workspaceName)}
          takenElsewhere={takenByPersonal}
          fromRoom={!!sheet.onCancelFromRoom}
          adding={adding}
          addError={addError}
          onClearAddError={setAddError}
          onAdd={(agent) => void add(agent)}
          onCancel={() => {
            focusAfter.current = null;
            setAddError(null);
            setSheet(null);
            sheet.onCancelFromRoom?.();
          }}
        />
      ) : null}
      {removeDialog}
    </section>
  );
}
