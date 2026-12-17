import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowRight,
  Check,
  ChevronLeft,
  CircleAlert,
  CloudOff,
  Info,
  Link,
  LoaderCircle,
} from "lucide-react";
import {
  MAX_PREFERRED_NAME_LENGTH,
  preferredNameFromInput,
} from "@dohc/workspace-contracts/chat-identity-values";
import type { AgentHue } from "@dohc/workspace-contracts/agent-hues";
import type { ActorPresentation, T3CodeModelChoice } from "../../ipc/bridgeContract";
import {
  AGENT_TOOLS,
  PROFILE_TOOLS,
  type AgentLaunch,
  type ProfileTool,
} from "../../agents/agentToolCatalog";
import {
  agentHandle,
  agentNameTaken,
  newAgentName,
  type AgentThread,
  type DesktopUserSettings,
} from "../../settings/userSettings";
import { AgentLinkAppMenu } from "../agentLinkApps";
import { Overlay } from "../Overlay";
import { CopyButton } from "../ui/CopyButton";
import { FieldError, IconButton, PrimaryButton, SecondaryButton } from "../ui/controls";
import { useRadioGroup, type SegmentedOption } from "../ui/SegmentedControl";
import { AgentToolSymbol } from "../ui/KindGlyph";
import { ChatAvatar } from "../workbench/ChatAvatar";
import { AgentMcpConfig, MCP_SETUP } from "./AgentMcpConfig";
import { HueControl, SwitchControl } from "./SettingRow";
import { T3_CODE, T3CodeChoice, type T3CodeThreadChoice } from "./T3CodeThread";
import { ToolThreadPicker, toolThreadNote, type ToolThreadChoice } from "./ToolThread";
import { ToolReadiness, type ReadinessTone } from "./ToolReadiness";

export type ToolTileState =
  | { status: "ready"; executable: string }
  | { status: "sign-in" | "update" | "not-found" | "unchecked" };

const TILE_STATE: Record<ToolTileState["status"], { text: string; tone: ReadinessTone }> = {
  ready: { text: "Ready", tone: "ready" },
  "sign-in": { text: "Sign in first", tone: "blocked" },
  update: { text: "Update first", tone: "blocked" },
  "not-found": { text: "Not found", tone: "unknown" },
  unchecked: { text: "Could not check", tone: "unknown" },
};

export type RunsWith = ProfileTool | "t3-code" | "mcp" | "link";

/**
 * The Agent link choice: none without a server account; while dohc reads the
 * account's agents; when it could not; or the server, the open workspace and
 * its link, which is null while the workspace doesn't sync to that server.
 */
export type AgentLinkChoice =
  | { status: "no-server" }
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; host: string; workspaceName: string; link: string | null };

/** What the sheet adds: the agent's fields, and the base of its id. */
export type NewAgent = {
  name: string;
  hue: AgentHue;
  enabled: boolean;
  allowShell?: boolean;
  launch?: AgentLaunch;
  // The agent's own thread in its tool. dohc forwards to it and never starts it.
  thread?: AgentThread;
  t3SignIn?: string;
  startThread?: {
    projectId: string;
    requestId: string;
    model?: T3CodeModelChoice;
    onStarted: (id: string) => void;
  };
  // A Claude Code, Codex, or OpenCode agent keeps its thread in each workspace under this
  // id, and continues `toolThread` in this one, or starts one with its next message.
  memory?: string;
  toolThread?: string;
  idBase: string;
};

function nameProblem(
  agents: DesktopUserSettings["agents"],
  value: string,
  takenElsewhere: (name: string) => boolean,
): string | null {
  try {
    const name = preferredNameFromInput(value);
    if (!name) return "Enter an agent name.";
    return agentNameTaken(agents, "", name) || takenElsewhere(name)
      ? "Another agent has this name."
      : null;
  } catch {
    return "This name cannot be used.";
  }
}

const baseName = (choice: RunsWith) =>
  choice === "t3-code"
    ? T3_CODE
    : (AGENT_TOOLS.find((entry) => entry.id === choice)?.name ?? "Agent");

const THREAD_SEARCH_ID = "agent-add-thread-search";

function isPrivateIpv4(a: number, b: number): boolean {
  return (
    a === 127 ||
    a === 10 ||
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

export function isPrivateServerHost(host: string): boolean {
  let hostname: string;
  try {
    hostname = (host.includes("://") ? new URL(host).hostname : new URL(`https://${host}`).hostname)
      .toLowerCase()
      .replace(/\.+$/u, "");
  } catch {
    return false;
  }
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    const ipv6 = hostname.slice(1, -1);
    if (ipv6 === "::1" || ipv6 === "::") return true;
    if (ipv6.startsWith("64:ff9b::")) return true;
    if (ipv6.startsWith("::ffff:")) {
      const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(ipv6.slice("::ffff:".length));
      if (hex) {
        const hi = Number.parseInt(hex[1]!, 16);
        return isPrivateIpv4((hi >> 8) & 0xff, hi & 0xff);
      }
    }
    const firstHex = /^([0-9a-f]{1,4}):/u.exec(ipv6);
    if (!firstHex) return false;
    const first = Number.parseInt(firstHex[1]!, 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    !hostname.includes(".") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".lan") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".home.arpa")
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(hostname);
  if (!ipv4) return false;
  return isPrivateIpv4(Number(ipv4[1]), Number(ipv4[2]));
}

export function agentLinkCloudWarning(linkUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(linkUrl);
  } catch {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/u, "");
  if (isPrivateServerHost(parsed.host)) {
    return "This server uses a local or private address. Cloud apps such as Claude and ChatGPT need a public HTTPS server to connect.";
  }
  if (parsed.protocol !== "https:") {
    return "This link uses HTTP instead of HTTPS. Cloud apps such as Claude and ChatGPT need a public HTTPS server to connect.";
  }
  if (hostname.endsWith(".ts.net")) {
    return "Tailscale addresses need Funnel turned on before cloud apps such as Claude and ChatGPT can connect.";
  }
  return null;
}

const HAS_SETUP: ReadonlySet<RunsWith> = new Set([...PROFILE_TOOLS, "t3-code", "mcp", "link"]);
const isProfileTool = (choice: RunsWith | null): choice is ProfileTool =>
  (PROFILE_TOOLS as readonly (RunsWith | null)[]).includes(choice);

const presentationFor = (hue: AgentHue): ActorPresentation => ({
  group: "",
  hue: hue === "olive" ? null : hue,
  self: false,
});

export function AddAgentSheet(props: {
  workspaceId: string;
  agents: DesktopUserSettings["agents"];
  // Each tool's readiness, or null while dohc looks or when it could not.
  toolState: (tool: ProfileTool) => ToolTileState | null;
  detectionFailed: boolean;
  // Looks for the tools again, such as after installing or signing in to one.
  onDetectAgain: () => void;
  hue: AgentHue;
  mcpConfig: (agentId: string) => string | null;
  mcpUnavailable: string | null;
  // The id an agent you run would get.
  mcpAgentId: string;
  agentLink: AgentLinkChoice;
  // A name one of your personal agents has.
  takenElsewhere: (name: string) => boolean;
  fromRoom?: boolean;
  adding: boolean;
  // Why the last Add added nothing, such as a thread T3 Code would not let dohc message.
  addError?: string | null;
  onClearAddError: (value: null) => void;
  onAdd: (agent: NewAgent, options?: { keepOpen?: boolean }) => Promise<string | null> | void;
  onDone: () => void;
  onCancel: () => void;
}) {
  const tools = PROFILE_TOOLS;
  const looking = !props.detectionFailed && tools.some((tool) => props.toolState(tool) === null);
  const readyTool = tools.find((tool) => props.toolState(tool)?.status === "ready");
  const [typed, setTyped] = useState<string | null>(null);
  const [initial, setInitial] = useState<RunsWith | null>(null);
  const start: RunsWith | null =
    initial ??
    (looking
      ? null
      : readyTool !== undefined
        ? readyTool
        : typed !== null
          ? "mcp"
          : props.agentLink.status === "loading"
            ? null
            : props.agentLink.status === "ready" && props.agentLink.link !== null
              ? "link"
              : "mcp");
  if (initial === null && start !== null) setInitial(start);
  const [picked, setPicked] = useState<RunsWith | null>(null);
  const choice = picked ?? start;
  const recheckable =
    !looking &&
    (props.detectionFailed ||
      tools.some((tool) =>
        ["unchecked", "sign-in", "not-found", "update"].includes(
          props.toolState(tool)?.status ?? "",
        ),
      ));
  const [setup, setSetup] = useState(false);
  const onSetup = setup && choice !== null && HAS_SETUP.has(choice);
  const formRef = useRef<HTMLFormElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (choice !== "link" || onSetup) return;
    const form = formRef.current;
    if (!form) return;
    const focused = document.activeElement;
    if (focused === null || focused === document.body || !form.contains(focused)) {
      form.querySelector<HTMLElement>('[data-testid="agent-runs-with-link"]')?.focus();
    }
  }, [choice, onSetup]);
  useLayoutEffect(() => {
    if (props.addError)
      document.getElementById("agent-add-error")?.scrollIntoView?.({ block: "nearest" });
  }, [props.addError]);
  const turned = useRef<"setup" | "choice" | "name" | null>(null);
  useLayoutEffect(() => {
    const to = turned.current;
    turned.current = null;
    const form = formRef.current;
    if (to === null || !form) return;
    if (to === "setup") {
      const first = form.querySelector<HTMLElement>(
        "[data-agent-add-setup] :is(button, input, select):not(:disabled, [tabindex='-1'])",
      );
      (first ?? backRef.current)?.focus();
    } else if (to === "name") {
      document.getElementById("agent-add-name")?.focus();
    } else {
      form.querySelector<HTMLElement>(`[data-testid="agent-runs-with-${choice}"]`)?.focus();
    }
  }, [onSetup, choice]);
  const turn = (to: "setup" | "choice" | "name") => {
    props.onClearAddError(null);
    turned.current = to;
    setSetup(to === "setup");
  };
  // The T3 Code thread to connect. Its title is the name until the person types one.
  const [thread, setThread] = useState<T3CodeThreadChoice | null>(null);
  const [newIn, setNewIn] = useState<string | null>(null);
  const [model, setModel] = useState<T3CodeModelChoice | null>(null);
  const [t3SignIn, setT3SignIn] = useState<string | null>(null);
  const { onClearAddError } = props;
  const pickThread = useCallback(
    (next: T3CodeThreadChoice | null) => {
      onClearAddError(null);
      setThread(next);
      setNewIn(null);
      setModel(null);
    },
    [onClearAddError],
  );
  const pickNew = useCallback(
    (projectId: string) => {
      setThread(null);
      onClearAddError(null);
      setNewIn(projectId);
    },
    [onClearAddError],
  );
  const [created, setCreated] = useState(new Map<string, { id: string; title: string }>());
  const destination = JSON.stringify([newIn, model?.instanceId, model?.model]);
  const started = created.get(destination);
  const startIds = useRef(new Map<string, string>());
  // A Claude Code, Codex, or OpenCode conversation to continue, or null for a new thread.
  // Kept with its tool, so another tool's choice never carries over.
  const [pickedThread, setPickedThread] = useState<{
    tool: RunsWith;
    thread: ToolThreadChoice;
  } | null>(null);
  const toolThread = pickedThread?.tool === choice ? pickedThread.thread : null;
  const [memory] = useState(() => crypto.randomUUID());
  const named = choice === "t3-code" ? thread : isProfileTool(choice) ? toolThread : null;
  const threadName = named?.title.trim().slice(0, MAX_PREFERRED_NAME_LENGTH).trim() ?? "";
  const name =
    typed ??
    newAgentName(props.agents, threadName || baseName(choice ?? "mcp"), props.takenElsewhere);
  const [hue, setHue] = useState<AgentHue>(props.hue);
  const [enabled, setEnabled] = useState(true);
  const [shownError, setShownError] = useState(false);
  const problem =
    nameProblem(props.agents, name, props.takenElsewhere) ??
    (choice === "t3-code" && !agentHandle(name.trim())
      ? "Use a shorter name with a letter or digit."
      : null);
  const error = problem === "Another agent has this name." || shownError ? problem : null;
  const handle = problem ? "" : agentHandle(name.trim());
  const [savedMcp, setSavedMcp] = useState<{ id: string; name: string; config: string } | null>(
    null,
  );
  const displayName = savedMcp?.name ?? name;
  const displayHandle = savedMcp ? agentHandle(savedMcp.name) : handle;
  const config = choice === "mcp" ? (savedMcp?.config ?? props.mcpConfig(props.mcpAgentId)) : null;
  const tool = isProfileTool(choice) ? choice : null;
  const state = tool ? props.toolState(tool) : null;
  const link = props.agentLink;
  const cloudWarning =
    link.status === "ready" && link.link !== null ? agentLinkCloudWarning(link.link) : null;

  const submit = () => {
    if (savedMcp) {
      props.onDone();
      return;
    }
    if (choice === null) return;
    if (!onSetup && HAS_SETUP.has(choice)) {
      if (choice !== "link" && problem) {
        setShownError(true);
        const field = document.getElementById("agent-add-name");
        field?.focus();
        field?.scrollIntoView?.({ block: "center" });
        return;
      }
      turn("setup");
      return;
    }
    if (choice === "link" || props.adding) return;
    if (problem) {
      setShownError(true);
      if (onSetup) {
        setTyped(name);
        turn("name");
      }
      return;
    }
    const trimmed = preferredNameFromInput(name)!;
    if (choice === "t3-code") {
      if (!t3SignIn) return;
      if (newIn !== null) {
        const key = JSON.stringify([destination, trimmed]);
        const requestId = startIds.current.get(key) ?? crypto.randomUUID();
        startIds.current.set(key, requestId);
        void props.onAdd({
          t3SignIn,
          name: trimmed,
          hue,
          enabled: true,
          ...(started
            ? { thread: { tool: "t3-code", id: started.id } }
            : {
                startThread: {
                  projectId: newIn,
                  requestId,
                  ...(model ? { model } : {}),
                  onStarted: (id: string) =>
                    setCreated((current) =>
                      new Map(current).set(destination, { id, title: trimmed }),
                    ),
                },
              }),
          idBase: "t3-code",
        });
        return;
      }
      if (!thread) return;
      void props.onAdd({
        t3SignIn,
        name: trimmed,
        hue,
        enabled: true,
        thread: { tool: "t3-code", id: thread.id },
        idBase: "t3-code",
      });
      return;
    }
    if (choice === "mcp") {
      void props.onAdd({ name: trimmed, hue, enabled: false, idBase: "agent" });
    } else if (tool !== null && state?.status === "ready") {
      void props.onAdd({
        name: trimmed,
        hue,
        enabled,
        ...(tool === "claude" || tool === "opencode" ? { allowShell: true } : {}),
        launch: { tool, executable: state.executable },
        memory,
        ...(toolThread ? { toolThread: toolThread.id } : {}),
        idBase: tool,
      });
    }
  };

  const options: (SegmentedOption<RunsWith> & { detail: ReactNode; hint?: string })[] = [
    ...tools.map((tool) => {
      const toolName = baseName(tool);
      const found = props.toolState(tool);
      return {
        value: tool,
        label: toolName,
        detail: found ? (
          <ToolReadiness tone={TILE_STATE[found.status].tone} className="min-w-0">
            {TILE_STATE[found.status].text}
          </ToolReadiness>
        ) : props.detectionFailed ? (
          "Could not check"
        ) : (
          <span className="flex text-muted">
            <LoaderCircle
              size={12}
              aria-label={`Looking for ${toolName}`}
              className="animate-spin"
            />
          </span>
        ),
        disabled: found?.status !== "ready",
        hint: found?.status === "update" ? `Update ${toolName} to use it here.` : undefined,
      };
    }),
    { value: "t3-code", label: T3_CODE, detail: "New or existing thread" },
    {
      value: "mcp",
      label: "Another agent",
      detail: "Through MCP",
      hint: "Claude Desktop, Cursor, or any local MCP app",
    },
    {
      value: "link",
      label: "Agent link",
      detail:
        link.status === "ready" ? (
          <span className="block truncate" title={link.host}>
            {link.host}
          </span>
        ) : link.status === "loading" ? (
          <span className="flex text-muted">
            <LoaderCircle
              size={12}
              aria-label="Looking for your server account"
              className="animate-spin"
            />
          </span>
        ) : (
          <span className="text-muted">
            {link.status === "failed" ? "Could not check" : "Not signed in to a server"}
          </span>
        ),
      disabled: link.status !== "ready",
      hint:
        link.status === "no-server"
          ? "Sign in to a server to connect Claude, ChatGPT, OpenClaw, or another agent with a link."
          : link.status === "ready"
            ? "Claude, ChatGPT, OpenClaw, and other MCP apps"
            : undefined,
    },
  ];
  const group = useRadioGroup({ value: choice, options, onChange: setPicked });

  const choosePage = (
    <>
      {choice === "link" ? (
        <div data-testid="agent-add-link-name" className="flex min-h-20 items-center gap-3">
          <span
            aria-hidden
            className="grid size-9 shrink-0 place-items-center rounded-lg border border-dashed border-line text-subtle"
          >
            <Link size={16} />
          </span>
          <p className="m-0 min-w-0 text-[13px] text-muted">You name it when it signs in.</p>
        </div>
      ) : (
        <div className="flex flex-wrap items-start gap-x-5 gap-y-3">
          <div className="min-w-0 flex-[1_1_240px]">
            <label htmlFor="agent-add-name" className="text-[13px] font-medium text-ink">
              Name
            </label>
            <div className="mt-1.5 flex items-center gap-2">
              <ChatAvatar name={name} kind="agent" presentation={presentationFor(hue)} />
              <input
                id="agent-add-name"
                data-testid="agent-add-name"
                autoFocus={picked === null}
                value={name}
                maxLength={MAX_PREFERRED_NAME_LENGTH}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={error ? true : undefined}
                aria-describedby="agent-add-name-note"
                onChange={(event) => {
                  setTyped(event.currentTarget.value);
                  setShownError(false);
                }}
                className={`h-9 min-w-0 flex-1 rounded-[10px] border bg-bg px-2.5 text-[13px] text-ink ${error ? "border-danger" : "border-line focus:border-ink"}`}
              />
            </div>
            <p
              id="agent-add-name-note"
              role={error ? "alert" : undefined}
              className={`mt-1 flex min-h-4 items-center gap-1 text-[12px] wrap-anywhere ${error ? "text-danger" : "text-muted"}`}
            >
              {error ? (
                <>
                  <CircleAlert size={12} aria-hidden />
                  {error}
                </>
              ) : handle ? (
                <>
                  Mention as{" "}
                  <span className="min-w-0 truncate text-ink" title={"@" + handle}>
                    @{handle}
                  </span>
                </>
              ) : null}
            </p>
          </div>
          <div className="flex flex-col gap-3.5">
            <span className="text-[13px] font-medium text-ink">Color</span>
            <HueControl label="Agent color" shape="agent" value={hue} onChange={setHue} />
          </div>
        </div>
      )}
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span id="agent-add-runs-with" className="text-[13px] font-medium text-ink">
            Runs with
          </span>
          {recheckable && (
            <SecondaryButton
              type="button"
              size="compact"
              onClick={() => {
                // Choose again from what the new look finds.
                setInitial(null);
                props.onDetectAgain();
              }}
            >
              Check again
            </SecondaryButton>
          )}
        </div>
        <div
          role="radiogroup"
          aria-labelledby="agent-add-runs-with"
          onKeyDown={group.onKeyDown}
          className="grid grid-cols-2 gap-2 max-[510px]:grid-cols-1"
        >
          {options.map(({ value, label, detail, hint, disabled }, index) => (
            <button
              key={value}
              {...group.radio(index)}
              data-testid={`agent-runs-with-${value}`}
              title={hint}
              className="agent-tool flex min-h-15 min-w-0 items-center gap-2.5 rounded-xl border border-line px-3 py-2 text-left transition-colors disabled:cursor-default enabled:hover:bg-hover"
            >
              <AgentToolSymbol tool={value} />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className={`text-[13px] font-medium ${disabled ? "text-muted" : "text-ink"}`}>
                  {label}
                </span>
                <span className="text-[12px] text-muted">{detail}</span>
              </span>
              {choice === value && (
                <Check size={16} strokeWidth={2.5} aria-hidden className="shrink-0" />
              )}
            </button>
          ))}
        </div>
      </div>
      {tool !== null ? (
        <div className="flex min-h-8 items-center gap-3">
          <div>
            <span id="agent-add-run-label" className="text-[13px] font-medium text-ink">
              Run on this computer
            </span>
            {props.fromRoom && (
              <p className="m-0 text-[12px] text-muted">
                {enabled
                  ? "When selected, this agent receives every message you send in the Room."
                  : "Turn this on to choose this agent in the Room."}
              </p>
            )}
          </div>
          <span className="ml-auto">
            <SwitchControl
              label="Run on this computer"
              labelledBy="agent-add-run-label"
              checked={enabled}
              onChange={setEnabled}
            />
          </span>
        </div>
      ) : choice && props.fromRoom ? (
        <p className="m-0 flex min-h-9 items-center text-[12px] text-muted">
          Only agents that run on this computer appear in the Room picker.
        </p>
      ) : null}
    </>
  );

  const setupPage =
    choice === "link" && link.status === "ready" ? (
      <>
        <div
          data-testid="agent-add-link"
          className="flex min-h-11 items-center gap-3 rounded-lg border border-line bg-bg px-3 py-2"
        >
          {link.link !== null ? (
            <Link size={14} aria-hidden className="shrink-0 text-muted" />
          ) : (
            <CloudOff size={14} aria-hidden className="shrink-0 text-muted" />
          )}
          <span className="min-w-0 truncate text-[13px] text-ink">{link.workspaceName}</span>
          <span className="ml-auto min-w-0 truncate text-[12px] text-muted">
            {link.link !== null ? link.host : "Not synced"}
          </span>
          <AgentLinkAppMenu link={link.link} server="dohc-personal" testId="agent-add-link-apps" />
        </div>
        <p data-testid="agent-add-link-note" className="m-0 -mt-2 text-[12px] text-muted">
          {link.link !== null
            ? "Copy the link and add it as a custom MCP connector in Claude, ChatGPT, OpenClaw, or another MCP app. Your browser opens to name it and choose what it can reach."
            : `Sync this workspace to ${link.host} to give an agent a link.`}
        </p>
        {cloudWarning !== null ? (
          <p
            data-testid="agent-add-link-private-note"
            className="m-0 -mt-1 flex items-start gap-2 rounded-lg bg-panel-2 px-3 py-2 text-[12px] text-muted"
          >
            <Info size={14} aria-hidden className="mt-0.5 shrink-0 text-subtle" />
            <span className="min-w-0">{cloudWarning}</span>
          </p>
        ) : null}
      </>
    ) : choice === "mcp" ? (
      <>
        <div data-testid="agent-add-connect" className="rounded-lg border border-line bg-bg">
          <AgentMcpConfig
            key={props.workspaceId}
            config={config}
            unavailable={props.mcpUnavailable}
            copyTestId="agent-add-config-copy"
            getText={async () => {
              if (savedMcp) return savedMcp.config;
              if (config === null || props.adding) return null;
              if (problem) {
                setShownError(true);
                return null;
              }
              const trimmed = preferredNameFromInput(name);
              if (!trimmed) return null;
              const id = await props.onAdd(
                { name: trimmed, hue, enabled: false, idBase: "agent" },
                { keepOpen: true },
              );
              if (!id) return null;
              const nextConfig = props.mcpConfig(id) ?? config;
              setSavedMcp({ id, name: trimmed, config: nextConfig });
              return nextConfig;
            }}
          />
        </div>
        {config !== null || link.status === "no-server" ? (
          <p data-testid="agent-add-mcp-note" className="m-0 -mt-2 text-[12px] text-muted">
            {[
              config !== null ? MCP_SETUP : null,
              link.status === "no-server"
                ? "To connect Claude, ChatGPT, or OpenClaw with a link instead, sign in to a server and sync this workspace."
                : null,
            ]
              .filter(Boolean)
              .join(" ")}
          </p>
        ) : null}
      </>
    ) : tool !== null ? (
      <>
        <ToolThreadPicker
          workspaceId={props.workspaceId}
          tool={tool}
          picked={toolThread}
          onPick={(thread) => setPickedThread(thread ? { tool, thread } : null)}
          newTitle={name.trim()}
          searchId={THREAD_SEARCH_ID}
        />
        <p data-testid="agent-add-thread-note" className="m-0 -mt-2 text-[12px] text-muted">
          {toolThreadNote(tool)}
        </p>
      </>
    ) : choice === "t3-code" && onSetup ? (
      <T3CodeChoice
        picked={thread?.id ?? null}
        onPick={pickThread}
        newThread={{
          title: started?.title ?? name.trim(),
          created: !!started,
          picked: newIn !== null,
          onPick: pickNew,
          model,
          onModel: (value) => {
            onClearAddError(null);
            setModel(value);
          },
        }}
        searchId={THREAD_SEARCH_ID}
        onReady={setT3SignIn}
      />
    ) : null;

  return (
    <Overlay
      onClose={props.adding ? undefined : savedMcp ? props.onDone : props.onCancel}
      panelProps={{ className: "agent-add-panel flex max-h-[calc(100%-1rem)] flex-col" }}
    >
      <form
        ref={formRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-add-title"
        data-testid="agent-add-sheet"
        data-page={onSetup ? "setup" : "choose"}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        className="dohc-elevated dohc-pop-in flex min-h-0 w-[min(556px,calc(100vw-32px))] flex-col overflow-hidden rounded-[21px] border border-line bg-panel"
      >
        <div className="flex shrink-0 items-center gap-2 px-6 pt-5 pb-3">
          {onSetup && !savedMcp ? (
            <IconButton
              ref={backRef}
              data-testid="agent-add-back"
              aria-label="Back"
              title="Back"
              disabled={props.adding}
              onClick={() => turn("choice")}
              className="-ml-1"
            >
              <ChevronLeft size={16} aria-hidden />
            </IconButton>
          ) : null}
          <h2
            id="agent-add-title"
            className="m-0 text-[19px] font-semibold tracking-tight text-ink"
          >
            {!onSetup
              ? "Add agent"
              : tool
                ? baseName(tool) + " thread"
                : choice === "t3-code"
                  ? "Connect T3 Code"
                  : choice === "link"
                    ? "Connect with a link"
                    : "Connect through MCP"}
          </h2>
          <span className="ml-auto shrink-0 text-[12px] text-muted">
            Step {onSetup ? 2 : 1} of 2
          </span>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 pt-1 pb-5">
          <div hidden={onSetup} className={onSetup ? "hidden" : "flex flex-col gap-4"}>
            {choosePage}
          </div>
          {choice !== null && HAS_SETUP.has(choice) ? (
            <div hidden={!onSetup} className={onSetup ? "flex flex-col gap-4" : "hidden"}>
              {choice !== "link" ? (
                <div data-testid="agent-add-summary" className="flex min-w-0 items-center gap-2.5">
                  <ChatAvatar
                    name={displayName}
                    kind="agent"
                    presentation={presentationFor(hue)}
                    size="row"
                  />
                  <span className="min-w-0 flex-1">
                    <span
                      data-testid="agent-add-summary-name"
                      className="block truncate text-[13px] font-medium text-ink"
                    >
                      {displayName}
                    </span>
                    <span className="block truncate text-[12px] text-muted">
                      {displayHandle ? "@" + displayHandle : baseName(choice)}
                    </span>
                  </span>
                </div>
              ) : null}
              <div inert={props.adding} data-agent-add-setup className="flex flex-col gap-4">
                {setupPage}
              </div>
            </div>
          ) : null}
          {props.addError ? (
            <FieldError id="agent-add-error" testId="agent-add-error">
              {props.addError}
            </FieldError>
          ) : null}
        </div>
        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-line px-6 py-4">
          {!savedMcp ? (
            <SecondaryButton type="button" disabled={props.adding} onClick={props.onCancel}>
              Cancel
            </SecondaryButton>
          ) : null}
          {!onSetup && choice !== null && HAS_SETUP.has(choice) ? (
            <PrimaryButton
              type="submit"
              data-testid="agent-add-next"
              className="inline-flex items-center gap-2"
              disabled={
                (choice === "link" && link.status !== "ready") ||
                (tool !== null && state?.status !== "ready")
              }
            >
              Next <ArrowRight size={15} aria-hidden />
            </PrimaryButton>
          ) : choice === "link" ? (
            // Nothing is added until the agent signs in, so the copy is the primary.
            <CopyButton
              primary
              label="Copy agent link"
              testId="agent-add-link-copy"
              disabled={link.status !== "ready" || link.link === null}
              getText={() => (link.status === "ready" ? link.link : null)}
            />
          ) : choice === "t3-code" && !t3SignIn ? null : (
            // Until dohc is allowed in T3 Code there is no thread to add.
            <PrimaryButton
              type="submit"
              data-testid="agent-add-confirm"
              aria-describedby={props.addError ? "agent-add-error" : undefined}
              disabled={
                props.adding ||
                choice === null ||
                (choice === "t3-code" && !thread && !newIn) ||
                (tool !== null && state?.status !== "ready")
              }
            >
              {props.adding
                ? "Adding…"
                : savedMcp
                  ? "Done"
                  : choice === "t3-code" && newIn && !started
                    ? "Create thread and add agent"
                    : "Add agent"}
            </PrimaryButton>
          )}
        </footer>
      </form>
    </Overlay>
  );
}
