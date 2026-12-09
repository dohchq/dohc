// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AGENTS_RESTRICTED_MESSAGE, type AgentToolsResult } from "../../agents/agentToolCatalog";
import type {
  AgentsListeningEvent,
  ChatChannelRecord,
  ChatDispatchPausedEvent,
  PersonalAgent,
  PersonalAgentChange,
  PersonalAgentChangeResult,
  PersonalAgentsAccount,
  PersonalAgentsEvent,
  RunnerSelfTestResult,
} from "../../ipc/bridgeContract";
import {
  DEFAULT_USER_SETTINGS,
  type DesktopUserSettings,
  type DesktopUserSettingsResult,
} from "../../settings/userSettings";
import { testAgent } from "../../testing/agentSettings";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { AgentList } from "./AgentList";
import { PERSONAL_AGENT_JOINED_NOTE as JOINED_NOTE } from "@dohc/security-contract/workspace-members";
import { agentLinkCloudWarning, isPrivateServerHost } from "./AddAgentSheet";

let pausedListener: ((event: ChatDispatchPausedEvent) => void) | null = null;
let _listeningListener: ((event: AgentsListeningEvent) => void) | null = null;

let personalListener: ((event: PersonalAgentsEvent) => void) | null = null;
const bridgeMock = {
  getUserSettings: vi.fn(async (): Promise<DesktopUserSettingsResult> => ({
    settings: SETTINGS,
    source: "stored",
  })),
  readWorkspaceTrust: vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
    workspaceId,
    trusted: true,
  })),
  setUserSettings: vi.fn(
    async (payload: {
      settings: DesktopUserSettings;
      base: DesktopUserSettings;
    }): Promise<DesktopUserSettingsResult> => ({ settings: payload.settings, source: "stored" }),
  ),
  readChatDispatchPaused: vi.fn(async () => ({ paused: false })),
  onChatDispatchPaused: vi.fn((listener: (event: ChatDispatchPausedEvent) => void) => {
    pausedListener = listener;
    return () => {
      pausedListener = null;
    };
  }),
  setChatDispatchPaused: vi.fn(async (_event: ChatDispatchPausedEvent) => undefined),
  listChatChannels: vi.fn(
    async (_payload: {
      workspaceId: string;
    }): Promise<{ channels: ChatChannelRecord[]; fileThreads: [] }> => ({
      channels: [],
      fileThreads: [],
    }),
  ),
  setChatArchived: vi.fn(
    async (_payload: {
      workspaceId: string;
      channelId: string;
      state: string;
    }): Promise<DesktopUserSettingsResult> => ({ settings: SETTINGS, source: "stored" }),
  ),
  readAgentsListening: vi.fn(
    async (_payload: Record<string, never>): Promise<AgentsListeningEvent> => ({ agentIds: [] }),
  ),
  onAgentsListening: vi.fn((listener: (event: AgentsListeningEvent) => void) => {
    _listeningListener = listener;
    return () => {
      _listeningListener = null;
    };
  }),
  readPersonalAgents: vi.fn(
    async (_payload: { refresh: boolean }): Promise<PersonalAgentsEvent> => ({ accounts: [] }),
  ),
  onPersonalAgents: vi.fn((listener: (event: PersonalAgentsEvent) => void) => {
    personalListener = listener;
    return () => {
      personalListener = null;
    };
  }),
  changePersonalAgent: vi.fn(
    async (_payload: {
      accountKey: string;
      agentId: string;
      change: PersonalAgentChange;
    }): Promise<PersonalAgentChangeResult> => ({ ok: true, personalAgents: { accounts: [] } }),
  ),
  runnerSelfTest: vi.fn(
    async (_payload: { workspaceId: string; agentId: string }): Promise<RunnerSelfTestResult> => ({
      ok: true,
      detail: "Runner self-test passed.",
    }),
  ),
  listAgentToolThreads: vi.fn(async (_payload: { workspaceId: string; tool: string }) => ({
    threads: [] as { id: string; title: string; updatedAt: string }[],
    limit: null as number | null,
  })),
  readAgentToolThread: vi.fn(
    async (_payload: {
      workspaceId: string;
      agentId: string;
    }): Promise<{ threadId: null } | { threadId: string; title: string }> => ({ threadId: null }),
  ),
  chooseAgentToolThread: vi.fn(async (_payload: Record<string, unknown>) => undefined),
  detectAgentTools: vi.fn(async (_payload: { workspaceId: string }): Promise<AgentToolsResult> => ({
    workingDirectory: "C:\\Work",
    tools: [
      {
        tool: "codex",
        executable: "C:\\Tools\\codex.exe",
        version: "0.98",
        auth: "signed-in",
        probe: "detected",
      },
    ],
  })),
};
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

const { launch: _launch, ...mcpOnly } = testAgent({
  name: "Claude in Terminal",
  hue: "rose",
  enabled: false,
});
const SETTINGS: DesktopUserSettings = {
  ...DEFAULT_USER_SETTINGS,
  agents: {
    default: testAgent({ name: "Claude Code" }),
    codex: testAgent({
      name: "Codex",
      hue: "blue",
      launch: { tool: "codex", executable: "C:\\Tools\\codex.exe" },
    }),
    terminal: mcpOnly,
  },
};

const detectTools = bridgeMock.detectAgentTools.getMockImplementation()!;
const listThreads = bridgeMock.listAgentToolThreads.getMockImplementation()!;
beforeEach(() => {
  vi.clearAllMocks();
  bridgeMock.detectAgentTools.mockImplementation(detectTools);
  bridgeMock.listAgentToolThreads.mockImplementation(listThreads);
  pausedListener = null;
  _listeningListener = null;
  personalListener = null;
});
afterEach(cleanup);

function renderList(fields: Partial<Parameters<typeof AgentList>[0]> = {}) {
  const onSave = vi.fn(
    async (settings: DesktopUserSettings): Promise<DesktopUserSettingsResult | null> => ({
      settings,
      source: "stored",
    }),
  );
  const onError = vi.fn();
  const onOpenSettingsFile = vi.fn();
  const onOrder = vi.fn(async (_order: readonly string[]) => true);
  const onNotice = vi.fn((_message: string, _undo?: () => void) => undefined);
  const list = (more: Partial<Parameters<typeof AgentList>[0]> = {}) => (
    <WorkspaceSessionProvider workspaceId={more.workspaceId ?? fields.workspaceId ?? "ws-1"}>
      <AgentList
        workspaceId="ws-1"
        workspaceName="Trip"
        settings={SETTINGS}
        config={null}
        sessionRecorderOn
        onSave={onSave}
        onOrder={onOrder}
        onError={onError}
        onNotice={onNotice}
        onOpenSettingsFile={onOpenSettingsFile}
        {...fields}
        {...more}
      />
    </WorkspaceSessionProvider>
  );
  const { rerender, unmount } = render(list());
  return {
    onSave,
    onOrder,
    onNotice,
    onError,
    onOpenSettingsFile,
    unmount,
    rerender: (more: Partial<Parameters<typeof AgentList>[0]>) => rerender(list(more)),
  };
}

const row = (name: string) => {
  const found = screen
    .queryAllByTestId("agent-row")
    .find((element) => element.getAttribute("aria-label") === name);
  if (!found) throw new Error(`No row for ${name}`);
  return found;
};
const page = () => within(screen.getByTestId("agent-page"));
const parts = (element: HTMLElement) =>
  Array.from(element.children, (part) => part.textContent).join(" | ");
const state = (name: string) => parts(within(row(name)).getByTestId("agent-state"));

async function openAgent(name: string) {
  const open = screen.queryByTestId("agent-page");
  if (open?.getAttribute("aria-label") === name) return page();
  if (open) await userEvent.click(screen.getByTestId("agent-back"));
  await userEvent.click(row(name));
  return page();
}
async function back() {
  await userEvent.click(screen.getByTestId("agent-back"));
}
async function chooseAction(name: string, action: string) {
  await openAgent(name);
  await userEvent.click(screen.getByRole("button", { name: `${name} actions` }));
  await userEvent.click(screen.getByRole("menuitem", { name: action }));
}
async function removeAgent(name: string) {
  await openAgent(name);
  await userEvent.click(page().getByRole("button", { name: `Remove ${name}` }));
}
const checkButton = () =>
  page().getByRole<HTMLButtonElement>("button", { name: /^(Send test|Try again)$/ });
async function check(name: string) {
  await openAgent(name);
  await userEvent.click(checkButton());
}

const sheet = () => within(screen.getByTestId("agent-add-sheet"));
const runsWith = (id: "claude" | "codex" | "mcp" | "link") =>
  screen.getByTestId<HTMLButtonElement>(`agent-runs-with-${id}`);
async function openAdd() {
  await userEvent.click(screen.getByRole("button", { name: "Add agent" }));
  return sheet();
}
async function addAgent(id: "codex" | "mcp") {
  await openAdd();
  if (id === "codex") await within(runsWith("codex")).findByText("Ready");
  await userEvent.click(runsWith(id));
  if (id === "codex") await userEvent.click(sheet().getByRole("button", { name: "Next" }));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
}

it("checks the agent again from the failed check's toast", async () => {
  bridgeMock.runnerSelfTest.mockResolvedValueOnce({
    ok: false,
    detail: "Runner exited before reporting self-test success.",
  });
  const { onError } = renderList();
  await check("Codex");
  await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
  const retry = onError.mock.calls[0]![2] as () => Promise<void>;
  await act(() => retry());
  expect(bridgeMock.runnerSelfTest).toHaveBeenLastCalledWith({
    workspaceId: "ws-1",
    agentId: "codex",
  });
  expect(page().getByText(/^Replied in \d+ s$/)).toBeTruthy();

  const running = deferred<RunnerSelfTestResult>();
  bridgeMock.runnerSelfTest.mockReturnValueOnce(running.promise);
  await check("Claude Code");
  await act(() => retry());
  expect(bridgeMock.runnerSelfTest).toHaveBeenCalledTimes(3);
  expect(onError).toHaveBeenLastCalledWith(
    "dohc could not check Codex.",
    undefined,
    expect.any(Function),
    [["Cause", "A check is already running. Try again when it finishes."]],
    "agent-check:ws-1:codex",
  );
  await act(async () => running.resolve({ ok: true, detail: "self-test ok" }));
  act(() => pausedListener?.({ paused: true }));
  await act(() => retry());
  expect(bridgeMock.runnerSelfTest).toHaveBeenCalledTimes(3);
  expect(onError).toHaveBeenLastCalledWith(
    "dohc could not check Codex.",
    undefined,
    expect.any(Function),
    [["Cause", "Agents are paused. Resume them, then try again."]],
    "agent-check:ws-1:codex",
  );
});

it("pauses every agent dohc starts that is on, and leaves the rest as they are", async () => {
  renderList({
    settings: {
      ...SETTINGS,
      agents: { ...SETTINGS.agents, off: testAgent({ name: "Codex off", enabled: false }) },
    },
  });
  await userEvent.click(screen.getByRole("button", { name: "Pause all agents" }));
  expect(bridgeMock.setChatDispatchPaused).toHaveBeenCalledWith({ paused: true });
  act(() => pausedListener?.({ paused: true }));
  expect(screen.getByRole("button", { name: "Resume agents" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(screen.getByTestId("agents-paused").textContent).toBe(
    "Paused until you resume or quit dohc.",
  );
  expect(state("Claude Code")).toBe("Your command | Paused");
  expect(state("Codex")).toBe("Codex | Paused");
  expect(state("Codex off")).toBe("Your command | Off");
  expect(state("Claude in Terminal")).toBe("Through MCP");
  const codex = await openAgent("Codex");
  expect(checkButton().disabled).toBe(true);
  expect(codex.getByText("Paused")).toBeTruthy();
  expect(codex.getByTestId("agents-check-note").textContent).toBe(
    "Agents are paused. Resume them, then try again.",
  );
  await back();
  await userEvent.click(screen.getByRole("button", { name: "Resume agents" }));
  expect(bridgeMock.setChatDispatchPaused).toHaveBeenLastCalledWith({ paused: false });
});

it("copies an MCP config that runs dohc's MCP server as the agent you run", async () => {
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  renderList({
    config: {
      command: "dohc-mcp",
      args: ["--workspace", "Trip", "--home", "Home"],
      workspacePath: "Trip",
      home: "Home",
    },
  });
  await user.click(row("Claude in Terminal"));
  const expected = {
    mcpServers: {
      dohc: {
        command: "dohc-mcp",
        args: ["--workspace", "Trip", "--home", "Home", "--agent-id", "terminal"],
      },
    },
  };
  expect(JSON.parse(page().getByTestId("mcp-config").textContent!)).toEqual(expected);
  await user.click(page().getByRole("button", { name: "Copy MCP config" }));
  expect(JSON.parse(writeText.mock.calls[0]![0])).toEqual(expected);
  writeText.mockRestore();
});

it("names a new agent, picks its color, and keeps a typed name when the choice changes", async () => {
  const { onSave } = renderList();
  await openAdd();
  await within(runsWith("codex")).findByText("Ready");
  const name = sheet().getByRole<HTMLInputElement>("textbox", { name: "Name" });
  expect(name.value).toBe("Codex 2");
  await userEvent.click(runsWith("mcp"));
  expect(name.value).toBe("Agent");
  await userEvent.clear(name);
  expect(sheet().queryByRole("alert")).toBeNull();
  await userEvent.click(sheet().getByRole("button", { name: "Next" }));
  expect(sheet().getByRole("alert").textContent).toBe("Enter an agent name.");
  expect(screen.getByTestId("agent-add-sheet").dataset.page).toBe("choose");
  await userEvent.type(name, "codex");
  expect(sheet().getByRole("alert").textContent).toBe("Another agent has this name.");
  await userEvent.clear(name);
  await userEvent.type(name, "Cursor");
  expect(sheet().getByText("@Cursor")).toBeTruthy();
  await userEvent.click(runsWith("codex"));
  expect(name.value).toBe("Cursor");
  await userEvent.click(sheet().getByRole("radio", { name: "Teal" }));
  await userEvent.click(sheet().getByRole("button", { name: "Next" }));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  expect(onSave.mock.calls[0]![0].agents["codex-2"]).toMatchObject({
    name: "Cursor",
    hue: "teal",
    enabled: true,
    memory: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
  expect(bridgeMock.chooseAgentToolThread).toHaveBeenCalledWith({
    workspaceId: "ws-1",
    agentId: "codex-2",
    tool: "codex",
    memory: onSave.mock.calls[0]![0].agents["codex-2"]!.memory,
    threadId: null,
  });
});

it("changes a Codex agent's thread only after a pick, and reads it again", async () => {
  bridgeMock.readAgentToolThread.mockResolvedValueOnce({
    threadId: "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e01",
    title: "Trip budget",
  });
  renderList();
  const details = await openAgent("Codex");
  expect((await details.findByTestId("agent-page-thread-title")).textContent).toContain(
    "Trip budget",
  );
  await userEvent.click(details.getByTestId("agent-page-thread-change"));
  const dialog = within(screen.getByTestId("tool-thread-change-dialog"));
  const confirm = dialog.getByTestId<HTMLButtonElement>("tool-thread-change-confirm");
  expect(confirm.disabled).toBe(true);
  await userEvent.click(dialog.getByTestId("tool-thread-new"));
  await userEvent.click(confirm);
  await waitFor(() => expect(screen.queryByTestId("tool-thread-change-dialog")).toBeNull());
  expect(bridgeMock.chooseAgentToolThread).toHaveBeenCalledWith({
    workspaceId: "ws-1",
    agentId: "codex",
    tool: "codex",
    threadId: null,
  });
  await waitFor(() =>
    expect(page().getByTestId("agent-page-thread-title").textContent).toContain(
      "Starts with the next message",
    ),
  );
});

it("doesn't give a new Codex agent the conversation picked for Claude Code", async () => {
  const tools = (["claude", "codex"] as const).map((tool) => ({
    tool,
    executable: `C:\\Tools\\${tool}.exe`,
    version: tool === "claude" ? "2.1.316" : "0.98",
    auth: "signed-in" as const,
    probe: "detected" as const,
  }));
  bridgeMock.detectAgentTools.mockImplementation(async () => ({
    workingDirectory: "C:\\Work",
    tools,
  }));
  bridgeMock.listAgentToolThreads.mockImplementation(async ({ tool }) => ({
    threads:
      tool === "claude"
        ? [
            {
              id: "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e01",
              title: "Trip budget",
              updatedAt: "2026-11-30T02:00:00.000Z",
            },
          ]
        : [],
    limit: tool === "codex" ? 400 : null,
  }));

  const { onSave } = renderList();
  await openAdd();
  await within(runsWith("claude")).findByText("Ready");
  await userEvent.click(runsWith("claude"));
  await userEvent.click(sheet().getByRole("button", { name: "Next" }));
  await userEvent.click(await sheet().findByRole("radio", { name: /Trip budget/ }));
  await userEvent.click(screen.getByTestId("agent-add-back"));
  await userEvent.click(runsWith("codex"));
  await userEvent.click(sheet().getByRole("button", { name: "Next" }));
  expect((await sheet().findByTestId("tool-threads-limit")).textContent).toContain(
    "dohc looked at your newest 400 Codex conversations.",
  );
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  expect(bridgeMock.chooseAgentToolThread).toHaveBeenCalledTimes(1);
  expect(bridgeMock.chooseAgentToolThread.mock.calls[0]![0]).toMatchObject({
    tool: "codex",
    threadId: null,
  });
});

it("gives a new Codex agent the conversation picked on its setup page before saving it", async () => {
  const thread = "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e0f";
  bridgeMock.listAgentToolThreads.mockImplementation(async ({ tool }) => ({
    threads:
      tool === "codex"
        ? [{ id: thread, title: "Plan the trip budget", updatedAt: "2026-11-30T02:00:00.000Z" }]
        : [],
    limit: null,
  }));
  const order: string[] = [];
  bridgeMock.chooseAgentToolThread.mockImplementationOnce(async () => {
    order.push("choose");
    return undefined;
  });
  const { onSave } = renderList();
  onSave.mockImplementationOnce(async (settings) => {
    order.push("save");
    return { settings, source: "stored" };
  });
  await openAdd();
  await within(runsWith("codex")).findByText("Ready");
  await userEvent.click(runsWith("codex"));
  await userEvent.click(sheet().getByRole("button", { name: "Next" }));
  expect(bridgeMock.listAgentToolThreads).toHaveBeenCalledWith({
    workspaceId: "ws-1",
    tool: "codex",
  });
  await userEvent.click(await sheet().findByRole("radio", { name: /Plan the trip budget/ }));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  await waitFor(() => expect(order).toEqual(["choose", "save"]));
  const [agentId, saved] = Object.entries(onSave.mock.calls[0]![0].agents).find(
    ([id]) => !(id in SETTINGS.agents),
  )!;
  expect(saved.name).toBe("Plan the trip budget");
  expect(bridgeMock.chooseAgentToolThread).toHaveBeenCalledWith({
    workspaceId: "ws-1",
    agentId,
    tool: "codex",
    memory: saved.memory,
    threadId: thread,
  });
});

it("adds an OpenCode agent that continues a conversation picked on its setup page, and asks before it runs commands", async () => {
  const thread = "ses_0123456789abcdefghijABCDEF";
  const opencode = (version: string) => ({
    workingDirectory: "C:\\Work",
    tools: [
      {
        tool: "opencode" as const,
        executable: "C:\\Tools\\opencode.exe",
        version,
        auth: "signed-in" as const,
        probe: "detected" as const,
      },
    ],
  });
  bridgeMock.detectAgentTools.mockImplementation(async () => opencode("1.18.31"));
  bridgeMock.listAgentToolThreads.mockImplementation(async ({ tool }) => ({
    threads:
      tool === "opencode"
        ? [{ id: thread, title: "Plan the trip budget", updatedAt: "2026-11-30T02:00:00.000Z" }]
        : [],
    limit: null,
  }));
  const { onSave, rerender } = renderList();
  await openAdd();
  await within(screen.getByTestId("agent-runs-with-opencode")).findByText("Update first");
  await userEvent.click(sheet().getByRole("button", { name: "Cancel" }));
  bridgeMock.detectAgentTools.mockImplementation(async () => opencode("1.19.6"));
  rerender({ workspaceId: "ws-2" });
  rerender({ workspaceId: "ws-1" });
  await openAdd();
  const tile = screen.getByTestId<HTMLButtonElement>("agent-runs-with-opencode");
  await within(tile).findByText("Ready");
  await userEvent.click(tile);
  await userEvent.click(sheet().getByRole("button", { name: "Next" }));
  expect(bridgeMock.listAgentToolThreads).toHaveBeenCalledWith({
    workspaceId: "ws-1",
    tool: "opencode",
  });
  expect(sheet().getByTestId("agent-add-thread-note").textContent).toContain(
    "Close a conversation you pick in OpenCode first",
  );
  await userEvent.click(await sheet().findByRole("radio", { name: /Plan the trip budget/ }));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  const [agentId, saved] = Object.entries(onSave.mock.calls[0]![0].agents).find(
    ([id]) => !(id in SETTINGS.agents),
  )!;
  expect(saved.launch).toEqual({ tool: "opencode", executable: "C:\\Tools\\opencode.exe" });
  expect(bridgeMock.chooseAgentToolThread).toHaveBeenCalledWith({
    workspaceId: "ws-1",
    agentId,
    tool: "opencode",
    memory: saved.memory,
    threadId: thread,
  });
  rerender({ settings: { ...SETTINGS, agents: { ...SETTINGS.agents, [agentId]: saved } } });
  await waitFor(() => expect(screen.queryByTestId("agent-add-sheet")).toBeNull());
  await openAgent("Plan the trip budget");
  const commands = page().getByRole("switch", { name: "Let Plan the trip budget run any command" });
  expect(commands.getAttribute("aria-checked")).toBe("false");
  await userEvent.click(commands);
  expect(screen.getByTestId("allow-shell-dialog")).toBeTruthy();
});

it("won't save an OpenCode agent's command with a flag dohc sets itself", async () => {
  const ada = testAgent({
    name: "Ada",
    launch: { tool: "opencode", executable: "C:\\Tools\\opencode.exe" },
  });
  const { onSave } = renderList({ settings: { ...SETTINGS, agents: { ada } } });
  const details = await openAgent("Ada");
  await userEvent.click(details.getByRole("button", { name: "Use your own command" }));
  const field = details.getByRole<HTMLInputElement>("textbox", { name: "Command that starts Ada" });
  await userEvent.type(field, " --agent build{Enter}", {
    initialSelectionStart: field.value.length,
    initialSelectionEnd: field.value.length,
  });
  expect(onSave).not.toHaveBeenCalled();
  expect(
    details.getByText("Its flags can only be --model, --variant, and --thinking."),
  ).toBeTruthy();
  await userEvent.clear(field);
  await userEvent.type(field, "C:\\Tools\\opencode.exe --model openai/gpt-5{Enter}");
  expect(onSave.mock.calls.at(-1)![0].agents.ada?.launch).toEqual({
    tool: "opencode",
    executable: "C:\\Tools\\opencode.exe",
    arguments: ["--model", "openai/gpt-5"],
  });
});

it("keeps a tool's profile when its command is saved as shown, and adds your own flags to it", async () => {
  const { onSave } = renderList();
  const details = await openAgent("Codex");
  await userEvent.click(details.getByRole("button", { name: "Use your own command" }));
  const field = details.getByRole<HTMLInputElement>("textbox", {
    name: "Command that starts Codex",
  });
  expect(field.value).toBe("C:\\Tools\\codex.exe");
  expect(
    details.getByText(
      "dohc adds its reply tool and sandbox. The conversation arrives through stdin. Flags you add apply only to runs you start, and can change what dohc adds.",
    ),
  ).toBeTruthy();
  await userEvent.type(field, "x", {
    initialSelectionStart: field.value.length,
    initialSelectionEnd: field.value.length,
  });
  expect(field.value).toBe("C:\\Tools\\codex.exex");
  expect(
    details.getByText("dohc runs this command as typed. The conversation arrives through stdin."),
  ).toBeTruthy();
  await userEvent.keyboard("{Backspace}{Enter}");
  expect(onSave).not.toHaveBeenCalled();
  await userEvent.click(details.getByRole("button", { name: "Use your own command" }));
  const again = details.getByRole<HTMLInputElement>("textbox", {
    name: "Command that starts Codex",
  });
  await userEvent.type(again, " --model o3{Enter}", {
    initialSelectionStart: again.value.length,
    initialSelectionEnd: again.value.length,
  });
  expect(onSave).toHaveBeenCalledOnce();
  expect(onSave.mock.calls[0]![0].agents.codex?.launch).toEqual({
    tool: "codex",
    executable: "C:\\Tools\\codex.exe",
    arguments: ["--model", "o3"],
  });
});

it("asks before letting a Claude Code agent run any command, and turns it off at once", async () => {
  const ada = testAgent({
    name: "Ada",
    launch: { tool: "claude", executable: "C:\\Tools\\claude.exe" },
  });
  const { onSave, rerender } = renderList({
    settings: { ...SETTINGS, agents: { ada, codex: SETTINGS.agents.codex! } },
  });
  const commands = () => page().getByRole("switch", { name: "Let Ada run any command" });
  await openAgent("Ada");
  expect(commands().getAttribute("aria-checked")).toBe("false");
  await userEvent.click(commands());
  await userEvent.click(within(screen.getByTestId("allow-shell-dialog")).getByText("Cancel"));
  expect(onSave).not.toHaveBeenCalled();
  await userEvent.click(commands());
  await userEvent.click(screen.getByTestId("allow-shell-confirm"));
  expect(onSave.mock.calls.at(-1)![0].agents.ada).toEqual({ ...ada, allowShell: true });
  rerender({
    settings: {
      ...SETTINGS,
      agents: { ada: { ...ada, allowShell: true }, codex: SETTINGS.agents.codex! },
    },
  });
  await userEvent.click(commands());
  expect(screen.queryByTestId("allow-shell-dialog")).toBeNull();
  expect(onSave.mock.calls.at(-1)![0].agents.ada).toEqual(ada);
  await openAgent("Codex");
  expect(page().queryByRole("switch", { name: "Let Codex run any command" })).toBeNull();
});

it("doesn't check an agent added in one workspace after the panel moves to another", async () => {
  const saving = deferred<DesktopUserSettingsResult | null>();
  const { onSave, rerender } = renderList();
  onSave.mockReturnValueOnce(saving.promise);
  await addAgent("codex");
  rerender({ workspaceId: "ws-2" });
  saving.resolve({ settings: SETTINGS, source: "stored" });
  await waitFor(() => expect(screen.queryByTestId("agent-add-sheet")).toBeNull());
  expect(bridgeMock.runnerSelfTest).not.toHaveBeenCalled();
});

it("keeps a later automations choice when an earlier one is undone", async () => {
  const claude = testAgent({ name: "Claude Code" });
  const codex = testAgent({ name: "Codex", hue: "blue" });
  const gemini = testAgent({ name: "Gemini", hue: "teal" });
  const { onOrder, onNotice, rerender } = renderList({
    settings: { ...SETTINGS, agents: { default: claude, codex, gemini } },
  });
  await chooseAction("Codex", "Use for automations");
  await vi.waitFor(() =>
    expect(onNotice).toHaveBeenCalledWith("Automations now wake Codex.", expect.any(Function)),
  );
  rerender({ settings: { ...SETTINGS, agents: { codex, default: claude, gemini } } });
  await chooseAction("Gemini", "Use for automations");
  await vi.waitFor(() =>
    expect(onNotice).toHaveBeenCalledWith("Automations now wake Gemini.", expect.any(Function)),
  );
  bridgeMock.getUserSettings.mockResolvedValueOnce({
    settings: { ...SETTINGS, agents: { gemini, codex, default: claude } },
    source: "stored",
  });
  onNotice.mock.calls[0]![1]!();
  await vi.waitFor(() =>
    expect(onOrder).toHaveBeenLastCalledWith(
      ["gemini", "default", "codex"],
      "dohc could not move Codex back.",
    ),
  );

  bridgeMock.getUserSettings.mockResolvedValueOnce({
    settings: { ...SETTINGS, agents: { gemini, codex } },
    source: "stored",
  });
  onNotice.mock.calls[0]![1]!();
  await vi.waitFor(() =>
    expect(onOrder).toHaveBeenLastCalledWith(
      ["gemini", "codex"],
      "dohc could not move Codex back.",
    ),
  );
});

it("removes an agent automations don't wake at once, and Undo puts it back where it was", async () => {
  const { onSave, onOrder, onNotice } = renderList();
  await removeAgent("Codex");
  expect(screen.queryByTestId("remove-agent-dialog")).toBeNull();
  const saved = onSave.mock.calls[0]![0];
  expect(Object.keys(saved.agents)).toEqual(["default", "terminal"]);
  await vi.waitFor(() =>
    expect(onNotice).toHaveBeenCalledWith("Removed Codex.", expect.any(Function)),
  );
  bridgeMock.getUserSettings.mockResolvedValueOnce({ settings: saved, source: "stored" });
  onNotice.mock.calls[0]![1]!();
  await vi.waitFor(() =>
    expect(onOrder).toHaveBeenCalledWith(["default", "codex", "terminal"], expect.any(String)),
  );
  expect(onSave).toHaveBeenCalledOnce();
  // Saved from the file Undo read, so main refuses it if Codex came back since.
  expect(bridgeMock.setUserSettings).toHaveBeenCalledWith({
    settings: { ...saved, agents: { ...saved.agents, codex: SETTINGS.agents.codex } },
    base: saved,
  });
});

it("asks before removing the agent automations wake, and names the one they wake next", async () => {
  const { onSave, onNotice } = renderList();
  await removeAgent("Claude Code");
  const dialog = within(screen.getByTestId("remove-agent-dialog"));
  expect(
    dialog.getByText("Its chat stays in Archived. Automations will wake Codex instead."),
  ).toBeTruthy();
  expect(onSave).not.toHaveBeenCalled();
  await userEvent.click(dialog.getByRole("button", { name: "Remove agent" }));
  expect(Object.keys(onSave.mock.calls[0]![0].agents)).toEqual(["codex", "terminal"]);
  await vi.waitFor(() =>
    expect(onNotice).toHaveBeenCalledWith("Removed Claude Code.", expect.any(Function)),
  );
});

it("leaves an agent that came back after Undo read the file", async () => {
  const { onSave, onOrder, onNotice, onError } = renderList();
  await removeAgent("Codex");
  await vi.waitFor(() =>
    expect(onNotice).toHaveBeenCalledWith("Removed Codex.", expect.any(Function)),
  );
  bridgeMock.getUserSettings.mockResolvedValueOnce({
    settings: onSave.mock.calls[0]![0],
    source: "stored",
  });
  bridgeMock.setUserSettings.mockRejectedValueOnce(
    new Error(
      "Error invoking remote method 'desktop:set-user-settings': AgentIdTakenError: dohc didn't add Codex because the settings file changed at the same time.",
    ),
  );
  onNotice.mock.calls[0]![1]!();
  await vi.waitFor(() =>
    expect(onError).toHaveBeenCalledWith(
      "Undo did not replace the new Codex, so the removed agent stays removed.",
    ),
  );
  expect(onOrder).not.toHaveBeenCalled();
});

const trust = (trusted: boolean | null) => ({ trusted, asking: false, onTrust: vi.fn() });

it("holds Check back in Restricted Mode with the band's words, and adds an agent without checking it", async () => {
  const restricted = trust(false);
  const { onSave, onError } = renderList({ trust: restricted });
  const band = screen.getByTestId("restricted-agents-state");
  expect(band.textContent).toContain(AGENTS_RESTRICTED_MESSAGE);
  expect(
    band.compareDocumentPosition(screen.getByTestId("agents")) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(screen.queryByTestId("agents-check-note")).toBeNull();
  await userEvent.click(within(band).getByRole("button", { name: "Trust workspace" }));
  expect(restricted.onTrust).toHaveBeenCalledOnce();
  const codex = await openAgent("Codex");
  expect(screen.getByTestId("restricted-agents-state")).toBeTruthy();
  expect(checkButton().disabled).toBe(true);
  expect(checkButton().title).toBe(AGENTS_RESTRICTED_MESSAGE);
  expect(codex.queryByTestId("agents-check-note")).toBeNull();
  await back();

  await addAgent("codex");
  await vi.waitFor(() => expect(onSave).toHaveBeenCalledOnce());
  expect(Object.keys(onSave.mock.calls[0]![0].agents)).toContain("codex-2");
  expect(bridgeMock.runnerSelfTest).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
  expect(screen.queryByText("Did not reply")).toBeNull();
  await userEvent.click(
    (await openAgent("Codex")).getByRole("switch", { name: "Run Codex on this computer" }),
  );
  expect(onSave).toHaveBeenCalledTimes(2);
});

// A joined workspace is a shared view too, and it has chat. The note says
// only why Send test is off, and only where there is an agent to test.
it("says Send test works only in your own workspace in a shared view, and only beside an agent", () => {
  const { rerender } = renderList({ sharedView: true });
  expect(screen.getByTestId("agents-check-note").textContent).toBe(
    "Send test works only in a workspace you own.",
  );
  rerender({ settings: { ...SETTINGS, agents: {} } });
  expect(screen.queryByTestId("agents-check-note")).toBeNull();
});

it("asks main whether the workspace is restricted when a closed panel's Try again runs", async () => {
  bridgeMock.runnerSelfTest.mockResolvedValueOnce({ ok: false, detail: "Codex timed out." });
  const { onError, unmount } = renderList({ trust: trust(true) });
  await check("Codex");
  await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
  unmount();
  bridgeMock.readWorkspaceTrust.mockResolvedValueOnce({ workspaceId: "ws-1", trusted: false });
  await act(() => (onError.mock.calls[0]![2] as () => Promise<void>)());
  expect(bridgeMock.runnerSelfTest).toHaveBeenCalledOnce();
  expect(onError).toHaveBeenLastCalledWith(
    "dohc could not check Codex.",
    undefined,
    expect.any(Function),
    [["Cause", AGENTS_RESTRICTED_MESSAGE]],
    "agent-check:ws-1:codex",
  );
});

it("asks main whether agents are paused when a closed panel's Try again runs", async () => {
  bridgeMock.runnerSelfTest.mockResolvedValueOnce({ ok: false, detail: "Codex timed out." });
  const { onError, unmount } = renderList();
  await check("Codex");
  await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
  unmount();
  bridgeMock.readChatDispatchPaused.mockResolvedValueOnce({ paused: true });
  await act(() => (onError.mock.calls[0]![2] as () => Promise<void>)());
  expect(bridgeMock.runnerSelfTest).toHaveBeenCalledOnce();
  expect(onError).toHaveBeenLastCalledWith(
    "dohc could not check Codex.",
    undefined,
    expect.any(Function),
    [["Cause", "Agents are paused. Resume them, then try again."]],
    "agent-check:ws-1:codex",
  );
});

const GROK_ID = `p-${"b".repeat(26)}`;
const NOVA_ID = `p-${"n".repeat(26)}`;
const GROK: PersonalAgent = {
  agentId: GROK_ID,
  name: "Grok Bot",
  hue: "teal",
  reportedProduct: "Grok",
  reportedVersion: "4.1",
  status: "active",
  createdAtMs: Date.UTC(2026, 10, 2),
  signedInAtMs: Date.UTC(2026, 10, 3, 10, 42),
  lastActionAtMs: null,
  reach: [
    { workspaceId: "ws-2", level: "view" },
    { workspaceId: "ws-1", level: "comment" },
  ],
};
const NOVA: PersonalAgent = {
  agentId: NOVA_ID,
  name: "Nova",
  hue: "plum",
  reportedProduct: null,
  reportedVersion: null,
  status: "signed_out",
  createdAtMs: Date.UTC(2026, 10, 3),
  signedInAtMs: null,
  lastActionAtMs: null,
  reach: [],
};
const ACCOUNT_KEY = "https://server.test#https://relay.test#user-1";
function account(
  agents: readonly PersonalAgent[] = [{ ...GROK, lastActionAtMs: Date.now() - 120_000 }, NOVA],
): PersonalAgentsAccount {
  return {
    accountKey: ACCOUNT_KEY,
    host: "relay.test",
    agentLinkOrigin: "https://relay.test",
    roster: {
      revision: 3,
      agents: [...agents],
      workspaces: [
        { workspaceId: "ws-1", name: "Trip", role: "owner" },
        { workspaceId: "ws-2", name: "Budget", role: "owner" },
      ],
    },
    failure: null,
  };
}

// Grok Bot also reaches Community, which its person joined, at Edit, and Old club, whose membership ended.
function joinedAccount(): PersonalAgentsAccount {
  const grok: PersonalAgent = {
    ...GROK,
    reach: [
      ...GROK.reach,
      { workspaceId: "ws-3", level: "edit" },
      { workspaceId: "ws-5", level: "comment" },
    ],
  };
  const base = account([grok, NOVA]);
  return {
    ...base,
    roster: {
      ...base.roster!,
      workspaces: [
        { workspaceId: "ws-3", name: "Community", role: "member" },
        ...base.roster!.workspaces,
        { workspaceId: "ws-4", name: "Club", role: "admin" },
        { workspaceId: "ws-5", name: "Old club", role: "ended" },
      ],
    },
  };
}
const personalIds = () =>
  screen
    .queryAllByTestId("agent-row")
    .filter((element) => element.dataset.personal !== undefined)
    .map((element) => element.dataset.agentId);

async function renderServer(
  fields: Partial<Parameters<typeof AgentList>[0]> = {},
  agents?: readonly PersonalAgent[],
) {
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({ accounts: [account(agents)] });
  const rendered = renderList(fields);
  await waitFor(() => expect(personalIds().length).toBeGreaterThan(0));
  return rendered;
}
const menuItems = async (name: string) => {
  await userEvent.click(screen.getByRole("button", { name: `${name} actions` }));
  return screen.getAllByRole("menuitem").map((item) => item.textContent);
};

it("changes what an agent can reach from its sheet", async () => {
  await renderServer();
  await openAgent("Grok Bot");
  await userEvent.click(page().getByRole("button", { name: "Change what Grok Bot can reach" }));
  const dialog = within(screen.getByRole("dialog", { name: "Change what Grok Bot can reach" }));
  expect(
    dialog
      .getAllByTestId("personal-agent-reach-row")
      .map((element) => element.querySelector("span")!.textContent),
  ).toEqual(["Trip", "Budget"]);
  expect(
    dialog
      .getByRole("radiogroup", { name: "What Grok Bot can do in Trip" })
      .querySelector("[aria-checked='true']")!.textContent,
  ).toBe("Comment");
  await userEvent.click(
    within(dialog.getByRole("radiogroup", { name: "What Grok Bot can do in Budget" })).getByRole(
      "radio",
      { name: "None" },
    ),
  );
  await userEvent.click(dialog.getByRole("button", { name: "Save reach" }));
  expect(bridgeMock.changePersonalAgent).toHaveBeenCalledExactlyOnceWith({
    accountKey: ACCOUNT_KEY,
    agentId: GROK_ID,
    change: { kind: "reach", reach: [{ workspaceId: "ws-1", level: "comment" }], revision: 3 },
    what: "change what Grok Bot can reach",
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("lists joined workspaces after owned ones, marked Member or Admin, with no Edit there", async () => {
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({ accounts: [joinedAccount()] });
  renderList();
  await waitFor(() => expect(personalIds().length).toBeGreaterThan(0));
  await openAgent("Grok Bot");
  // Edit acts as Comment in a joined workspace, so the page says Comment.
  expect(
    page()
      .getAllByTestId("personal-agent-reach-entry")
      .map((row) => row.textContent),
  ).toEqual(["TripComment", "BudgetView", "CommunityMemberComment", "ClubAdminNone"]);
  expect(page().getAllByTestId("personal-agent-role")[0]!.title).toBe(JOINED_NOTE);
  expect(page().getByTestId("personal-agent-joined-note").textContent).toBe(JOINED_NOTE);

  await userEvent.click(page().getByRole("button", { name: "Change what Grok Bot can reach" }));
  const dialog = within(screen.getByRole("dialog", { name: "Change what Grok Bot can reach" }));
  expect(dialog.getAllByTestId("personal-agent-reach-row").map((row) => row.dataset.role)).toEqual([
    "owner",
    "owner",
    "member",
    "admin",
  ]);
  expect(dialog.getByTestId("personal-agent-joined-note").textContent).toBe(JOINED_NOTE);
  const community = dialog.getByRole("radiogroup", { name: "What Grok Bot can do in Community" });
  expect(
    within(community)
      .getAllByRole("radio")
      .map((radio) => radio.textContent),
  ).toEqual(["None", "View", "Comment"]);
  expect(community.querySelector("[aria-checked='true']")!.textContent).toBe("Comment");
  expect(
    within(dialog.getByRole("radiogroup", { name: "What Grok Bot can do in Trip" }))
      .getAllByRole("radio")
      .map((radio) => radio.textContent),
  ).toEqual(["None", "View", "Comment", "Edit"]);
  await userEvent.click(
    within(dialog.getByRole("radiogroup", { name: "What Grok Bot can do in Club" })).getByRole(
      "radio",
      { name: "View" },
    ),
  );
  await userEvent.click(dialog.getByRole("button", { name: "Save reach" }));
  // The ended workspace stays as it was: only its own Remove drops it.
  expect(bridgeMock.changePersonalAgent).toHaveBeenCalledExactlyOnceWith({
    accountKey: ACCOUNT_KEY,
    agentId: GROK_ID,
    change: {
      kind: "reach",
      reach: [
        { workspaceId: "ws-1", level: "comment" },
        { workspaceId: "ws-2", level: "view" },
        { workspaceId: "ws-3", level: "comment" },
        { workspaceId: "ws-4", level: "view" },
        { workspaceId: "ws-5", level: "comment" },
      ],
      revision: 3,
    },
    what: "change what Grok Bot can reach",
  });
});

it("gives an agent link on Add agent and Sign in again in a joined workspace, named by its id on the relay", async () => {
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({ accounts: [joinedAccount()] });
  renderList({ workspaceId: "local-copy", membersWorkspaceId: "ws-3", workspaceName: "Community" });
  await waitFor(() => expect(personalIds().length).toBeGreaterThan(0));

  await openAgent("Nova");
  const copy = page().getByTestId<HTMLButtonElement>("personal-agent-link-copy");
  expect(copy.disabled).toBe(false);
  expect(page().queryByTestId("personal-agent-link-reason")).toBeNull();
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await userEvent.click(copy);
  expect(writeText).toHaveBeenCalledExactlyOnceWith("https://relay.test/mcp/agent/w/ws-3");
  writeText.mockRestore();
  await back();

  await openAdd();
  await userEvent.click(runsWith("link"));
  await userEvent.click(sheet().getByRole("button", { name: "Next" }));
  expect(screen.getByTestId("agent-add-link").textContent).toContain("relay.test");
  expect(screen.getByTestId("agent-add-link-note").textContent).not.toContain(
    "Sync this workspace",
  );
});

it("shows a workspace whose membership ended with Remove, and says why in a toast with no Try again when Remove fails", async () => {
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({ accounts: [joinedAccount()] });
  const { onError } = renderList();
  await waitFor(() => expect(personalIds().length).toBeGreaterThan(0));
  await openAgent("Grok Bot");
  const ended = page().getByTestId("personal-agent-reach-ended");
  expect(ended.textContent).toBe(
    "Old clubReaches nothing here. If you rejoin, choose its reach again.Membership endedRemove",
  );
  let answer: (result: { ok: false; error: string }) => void = () => {};
  bridgeMock.changePersonalAgent.mockReturnValueOnce(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  const remove = within(ended).getByRole<HTMLButtonElement>("button", {
    name: "Remove Old club from what Grok Bot can reach",
  });
  await userEvent.click(remove);
  expect(bridgeMock.changePersonalAgent).toHaveBeenCalledExactlyOnceWith({
    accountKey: ACCOUNT_KEY,
    agentId: GROK_ID,
    change: {
      kind: "reach",
      reach: [
        { workspaceId: "ws-2", level: "view" },
        { workspaceId: "ws-1", level: "comment" },
        { workspaceId: "ws-3", level: "edit" },
      ],
      revision: 3,
    },
    what: "remove Old club from Grok Bot's reach",
  });
  expect(remove.textContent).toBe("Removing…");
  expect(remove.disabled).toBe(true);
  // A browser takes focus from a button it disables, and focus lands on the page. The failed Remove gets it back.
  act(() => {
    const away = document.body.appendChild(document.createElement("button"));
    away.focus();
    away.remove();
  });
  expect(document.activeElement).toBe(document.body);
  act(() =>
    answer({
      ok: false,
      error: "What Grok Bot can reach changed. Check it and try again.",
    }),
  );
  await waitFor(() => expect(remove.disabled).toBe(false));
  expect(remove.textContent).toBe("Remove");
  expect(document.activeElement).toBe(remove);
  // The refused change named a stale revision, so trying it again would fail again.
  expect(onError).toHaveBeenCalledWith(
    "What Grok Bot can reach changed. Check it and try again.",
    undefined,
    undefined,
  );
  // Once the relay drops it, the row goes. A Remove the person left keeps no claim on focus.
  remove.focus();
  await userEvent.click(page().getByText("Activity"));
  expect(document.activeElement).toBe(document.body);
  act(() => personalListener!({ accounts: [account()] }));
  expect(page().queryByTestId("personal-agent-reach-ended")).toBeNull();
  expect(document.activeElement).toBe(document.body);
  // A focused Remove hands focus to Change when its row goes.
  act(() => personalListener!({ accounts: [joinedAccount()] }));
  page().getByTestId("personal-agent-reach-remove").focus();
  act(() => personalListener!({ accounts: [account()] }));
  expect(page().queryByTestId("personal-agent-reach-ended")).toBeNull();
  expect(document.activeElement).toBe(page().getByTestId("personal-agent-reach"));
  expect(page().queryByTestId("personal-agent-joined-note")).toBeNull();
});

it("shows a workspace listed while the reach sheet is open at the reach the agent holds there, and saves that", async () => {
  await renderServer();
  await openAgent("Grok Bot");
  await userEvent.click(page().getByRole("button", { name: "Change what Grok Bot can reach" }));
  const dialog = within(screen.getByRole("dialog", { name: "Change what Grok Bot can reach" }));
  const base = account();
  act(() =>
    personalListener!({
      accounts: [
        {
          ...base,
          roster: {
            ...base.roster!,
            agents: [
              { ...GROK, reach: [...GROK.reach, { workspaceId: "ws-3", level: "comment" }] },
              NOVA,
            ],
            workspaces: [
              ...base.roster!.workspaces,
              { workspaceId: "ws-3", name: "Community", role: "member" },
            ],
          },
        },
      ],
    }),
  );
  expect(
    dialog
      .getByRole("radiogroup", { name: "What Grok Bot can do in Community" })
      .querySelector("[aria-checked='true']")!.textContent,
  ).toBe("Comment");
  await userEvent.click(dialog.getByRole("button", { name: "Save reach" }));
  expect(bridgeMock.changePersonalAgent).toHaveBeenCalledExactlyOnceWith({
    accountKey: ACCOUNT_KEY,
    agentId: GROK_ID,
    change: {
      kind: "reach",
      reach: [
        { workspaceId: "ws-1", level: "comment" },
        { workspaceId: "ws-2", level: "view" },
        { workspaceId: "ws-3", level: "comment" },
      ],
      revision: 3,
    },
    what: "change what Grok Bot can reach",
  });
});

it("drops the sheet's choices when the roster changes under it, and asks to check and save again", async () => {
  await renderServer();
  await openAgent("Grok Bot");
  await userEvent.click(page().getByRole("button", { name: "Change what Grok Bot can reach" }));
  const dialog = within(screen.getByRole("dialog", { name: "Change what Grok Bot can reach" }));
  const budget = () =>
    dialog
      .getByRole("radiogroup", { name: "What Grok Bot can do in Budget" })
      .querySelector("[aria-checked='true']")!.textContent;
  const held = budget();
  await userEvent.click(
    within(dialog.getByRole("radiogroup", { name: "What Grok Bot can do in Budget" })).getByRole(
      "radio",
      { name: held === "Comment" ? "View" : "Comment" },
    ),
  );
  // A rejoin elsewhere moves the roster's revision while the sheet is open.
  const base = account();
  act(() =>
    personalListener!({
      accounts: [{ ...base, roster: { ...base.roster!, revision: 4 } }],
    }),
  );
  expect(budget()).toBe(held);
  await userEvent.click(dialog.getByRole("button", { name: "Save reach" }));
  expect((await dialog.findByTestId("personal-agent-reach-error")).textContent).toBe(
    "What Grok Bot can reach changed. Check it and save again.",
  );
  expect(bridgeMock.changePersonalAgent).not.toHaveBeenCalled();
  await userEvent.click(dialog.getByRole("button", { name: "Save reach" }));
  expect(bridgeMock.changePersonalAgent).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ change: expect.objectContaining({ revision: 4 }) }),
  );
});

it("says above the sheet's buttons why a reach save failed, and keeps the choices", async () => {
  const { onError } = await renderServer();
  bridgeMock.changePersonalAgent.mockResolvedValueOnce({
    ok: false,
    error: "relay.test could not change Grok Bot right now. Try again shortly.",
  });
  await openAgent("Grok Bot");
  await userEvent.click(page().getByRole("button", { name: "Change what Grok Bot can reach" }));
  const dialog = within(screen.getByRole("dialog", { name: "Change what Grok Bot can reach" }));
  await userEvent.click(
    within(dialog.getByRole("radiogroup", { name: "What Grok Bot can do in Budget" })).getByRole(
      "radio",
      { name: "Comment" },
    ),
  );
  await userEvent.click(dialog.getByRole("button", { name: "Save reach" }));
  const alert = await dialog.findByTestId("personal-agent-reach-error");
  expect(alert.textContent).toBe(
    "relay.test could not change Grok Bot right now. Try again shortly.",
  );
  expect(
    alert.nextElementSibling!.contains(dialog.getByRole("button", { name: "Save reach" })),
  ).toBe(true);
  expect(
    dialog
      .getByRole("radiogroup", { name: "What Grok Bot can do in Budget" })
      .querySelector("[aria-checked='true']")!.textContent,
  ).toBe("Comment");
  expect(dialog.getByRole<HTMLButtonElement>("button", { name: "Save reach" }).disabled).toBe(
    false,
  );
  // The sheet shows its own failure; no toast while it is open.
  expect(onError).not.toHaveBeenCalled();
});

it("signs an agent out after asking, and its page dims with no reach", async () => {
  await renderServer();
  await openAgent("Grok Bot");
  await userEvent.click(page().getByTestId("personal-agent-sign-out"));
  const dialog = within(screen.getByRole("dialog", { name: "Sign out Grok Bot?" }));
  expect(dialog.getByText("Its posts and changes stay in History.")).toBeTruthy();
  await userEvent.click(dialog.getByRole("button", { name: "Sign out" }));
  expect(bridgeMock.changePersonalAgent).toHaveBeenCalledExactlyOnceWith({
    accountKey: ACCOUNT_KEY,
    agentId: GROK_ID,
    change: { kind: "sign-out" },
    what: "sign out Grok Bot",
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() =>
    personalListener!({
      accounts: [account([{ ...GROK, status: "signed_out", reach: [] }, NOVA])],
    }),
  );
  expect(screen.getByTestId("agent-page").dataset.status).toBe("signed_out");
  expect(parts(page().getByTestId("agent-page-subtitle"))).toBe(
    "@GrokBot | Through agent link | relay.test | Signed out",
  );
  expect(page().getByTestId("agent-page-subtitle").parentElement!.getAttribute("class")).toContain(
    "opacity-50",
  );
  expect(page().queryByTestId("personal-agent-reach-list")).toBeNull();
  expect(page().queryByTestId("personal-agent-sign-out")).toBeNull();
  expect(await menuItems("Grok Bot")).toEqual(["Rename", "Remove"]);
});

it("removes a signed-out agent, and Undo brings it back signed out", async () => {
  const { onNotice } = await renderServer();
  await chooseAction("Nova", "Remove");
  await waitFor(() => expect(onNotice).toHaveBeenCalledWith("Removed Nova.", expect.any(Function)));
  expect(bridgeMock.changePersonalAgent).toHaveBeenCalledExactlyOnceWith({
    accountKey: ACCOUNT_KEY,
    agentId: NOVA_ID,
    change: { kind: "remove" },
    what: "remove Nova",
  });
  act(() => personalListener!({ accounts: [account([GROK])] }));
  expect(screen.queryByTestId("agent-page")).toBeNull();
  expect(personalIds()).toEqual([GROK_ID]);
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Agents" }));
  act(() => onNotice.mock.calls[0]![1]!());
  await waitFor(() =>
    expect(bridgeMock.changePersonalAgent).toHaveBeenLastCalledWith({
      accountKey: ACCOUNT_KEY,
      agentId: NOVA_ID,
      change: { kind: "restore" },
      what: "bring back Nova",
    }),
  );
  act(() => personalListener!({ accounts: [account([GROK, NOVA])] }));
  expect(state("Nova")).toBe("Through agent link | relay.test | Signed out");
});

it("opens the agent a notice names on a page of its own, with that agent's reach", async () => {
  const irisId = `p-${"c".repeat(26)}`;
  const iris: PersonalAgent = {
    ...GROK,
    agentId: irisId,
    name: "Iris",
    hue: "plum",
    reach: [{ workspaceId: "ws-2", level: "comment" }],
  };
  const { rerender } = await renderServer({}, [GROK, iris]);
  await openAgent("Grok Bot");
  await userEvent.click(page().getByRole("button", { name: "Change what Grok Bot can reach" }));
  const grok = within(screen.getByRole("dialog", { name: "Change what Grok Bot can reach" }));
  await userEvent.click(
    within(grok.getByRole("radiogroup", { name: "What Grok Bot can do in Budget" })).getByRole(
      "radio",
      { name: "Comment" },
    ),
  );
  rerender({ openAgent: { agentId: irisId } });
  await waitFor(() =>
    expect(screen.getByTestId("agent-page").getAttribute("aria-label")).toBe("Iris"),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  await userEvent.click(page().getByRole("button", { name: "Change what Iris can reach" }));
  const irisSheet = within(screen.getByRole("dialog", { name: "Change what Iris can reach" }));
  expect(
    irisSheet
      .getByRole("radiogroup", { name: "What Iris can do in Trip" })
      .querySelector("[aria-checked='true']")!.textContent,
  ).toBe("None");
  await userEvent.click(irisSheet.getByRole("button", { name: "Save reach" }));
  expect(bridgeMock.changePersonalAgent).toHaveBeenCalledExactlyOnceWith({
    accountKey: ACCOUNT_KEY,
    agentId: irisId,
    change: { kind: "reach", reach: [{ workspaceId: "ws-2", level: "comment" }], revision: 3 },
    what: "change what Iris can reach",
  });
});

it("opens a personal agent's page after it was renamed on another computer", async () => {
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({
    accounts: [account([{ ...GROK, name: "Grok" }, NOVA])],
  });
  renderList({ openAgent: { agentId: GROK_ID } });
  await waitFor(() =>
    expect(screen.getByTestId("agent-page").getAttribute("aria-label")).toBe("Grok"),
  );
});

it("holds a skeleton row where personal agents will appear until the first roster answers", async () => {
  let answer: (event: PersonalAgentsEvent) => void = () => {};
  bridgeMock.readPersonalAgents.mockReturnValueOnce(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  renderList();
  // The local agents show at once; the personal ones wait under them.
  const agents = await screen.findByTestId("agents");
  expect(within(agents).getByTestId("personal-agents-loading").textContent).toBe(
    "Loading your agents…",
  );
  expect(screen.queryByTestId("personal-agents-retry")).toBeNull();
  expect(screen.queryByTestId("agents-empty")).toBeNull();
  act(() => answer({ accounts: [account()] }));
  await waitFor(() => expect(personalIds()).toEqual([GROK_ID, NOVA_ID]));
  expect(screen.queryByTestId("personal-agents-loading")).toBeNull();

  // A read again keeps the rows it has, with no skeleton.
  act(() => personalListener?.({ accounts: [account()] }));
  expect(personalIds()).toEqual([GROK_ID, NOVA_ID]);
  expect(screen.queryByTestId("personal-agents-loading")).toBeNull();
});

it("puts Add agent in the empty state when there are no agents", async () => {
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({ accounts: [] });
  renderList({ settings: { ...SETTINGS, agents: {} } });
  const empty = await screen.findByTestId("agents-empty");
  expect(screen.getAllByRole("button", { name: "Add agent" })).toEqual([
    within(empty).getByRole("button", { name: "Add agent" }),
  ]);
  await userEvent.click(within(empty).getByRole("button", { name: "Add agent" }));
  expect(screen.getByTestId("agent-add-sheet")).toBeTruthy();
});

it("holds a skeleton row in place of the list while an account's first roster is unread", async () => {
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({
    accounts: [{ ...account(), roster: null, failure: null }],
  });
  renderList({ settings: { ...SETTINGS, agents: {} } });
  expect((await screen.findByTestId("personal-agents-loading")).textContent).toBe(
    "Loading your agents…",
  );
  expect(screen.queryByTestId("agents-empty")).toBeNull();
  expect(screen.queryByTestId("personal-agents-retry")).toBeNull();
  expect(screen.getAllByRole("button", { name: "Add agent" })).toHaveLength(1);
});

it("says in the list that the account's agents couldn't be listed, with the cause in a toast", async () => {
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({
    accounts: [
      {
        ...account(),
        roster: null,
        failure: "dohc could not list your personal agents. Check your connection.",
      },
    ],
  });
  const { onError } = renderList();
  expect((await screen.findByTestId("personal-agents-retry")).textContent).toContain(
    "dohc could not list your agents on relay.test.",
  );
  await waitFor(() =>
    expect(onError).toHaveBeenCalledWith(
      "dohc could not list your personal agents. Check your connection.",
      undefined,
      expect.any(Function),
      undefined,
      `personal-agents:${ACCOUNT_KEY}`,
    ),
  );
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({ accounts: [account()] });
  await userEvent.click(
    within(screen.getByTestId("personal-agents-retry")).getByRole("button", { name: "Try again" }),
  );
  await waitFor(() => expect(personalIds()).toEqual([GROK_ID, NOVA_ID]));
  expect(bridgeMock.readPersonalAgents).toHaveBeenLastCalledWith({ refresh: true });
  expect(screen.queryByTestId("personal-agents-retry")).toBeNull();
});

function agentChat(id: string, agentId: string, name: string): ChatChannelRecord {
  return {
    id,
    name,
    slug: `agent-${agentId}`,
    kind: "agent",
    agentId,
    createdAtMs: 1,
    updatedAtMs: 1,
  } as ChatChannelRecord;
}

it("lists archived agents and removed agents' chats under Archived, with their actions", async () => {
  bridgeMock.listChatChannels.mockResolvedValue({
    channels: [
      agentChat("chat-codex", "codex", "Codex"),
      agentChat("chat-gone", "gone", "Old helper"),
      agentChat("chat-hidden", "hidden", "Hidden"),
    ],
    fileThreads: [],
  });
  const settings: DesktopUserSettings = {
    ...SETTINGS,
    sidebar: {
      ...SETTINGS.sidebar,
      archivedChats: { "ws-1": ["chat-codex"] },
      hiddenChats: { "ws-1": ["chat-hidden"] },
    },
  };
  const { onNotice } = renderList({ settings });
  const archived = within(await screen.findByTestId("agents-archived"));
  expect(
    screen.queryAllByTestId("agent-row").map((element) => element.getAttribute("aria-label")),
  ).toEqual(["Claude Code", "Claude in Terminal"]);
  expect(
    archived.getAllByTestId("agent-row-archived").map((element) => element.dataset.agentId),
  ).toEqual(["codex"]);
  expect(
    archived.getAllByTestId("agent-row-removed").map((element) => element.textContent),
  ).toEqual(["Old helperRemovedRemove from list"]);

  await userEvent.click(archived.getByRole("button", { name: "Unarchive Codex" }));
  expect(bridgeMock.setChatArchived).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "ws-1",
    channelId: "chat-codex",
    state: "active",
  });

  await userEvent.click(
    archived.getByRole("button", { name: "Remove Old helper's chat from the list" }),
  );
  await vi.waitFor(() =>
    expect(onNotice).toHaveBeenCalledWith(
      "Removed Old helper's chat from the list.",
      expect.any(Function),
    ),
  );
  expect(bridgeMock.setChatArchived).toHaveBeenLastCalledWith({
    workspaceId: "ws-1",
    channelId: "chat-gone",
    state: "hidden",
  });
  onNotice.mock.lastCall![1]!();
  await vi.waitFor(() =>
    expect(bridgeMock.setChatArchived).toHaveBeenLastCalledWith({
      workspaceId: "ws-1",
      channelId: "chat-gone",
      state: "active",
    }),
  );

  expect(archived.getByRole("button", { name: "Remove Codex" })).toBeTruthy();
  await userEvent.click(archived.getByRole("button", { name: "Codex" }));
  expect(screen.getByTestId("agent-page").dataset.agentId).toBe("codex");
  await back();
  expect(document.activeElement).toBe(
    within(screen.getByTestId("agents-archived")).getByRole("button", { name: "Codex" }),
  );
});

it("classifies private, HTTP, Tailscale, and public agent link hosts", () => {
  expect(isPrivateServerHost("127.0.0.1:52153")).toBe(true);
  expect(isPrivateServerHost("localhost:1790")).toBe(true);
  expect(isPrivateServerHost("localhost.")).toBe(true);
  expect(isPrivateServerHost("app.localhost")).toBe(true);
  expect(isPrivateServerHost("[::1]:1790")).toBe(true);
  expect(isPrivateServerHost("[::]:1790")).toBe(true);
  expect(isPrivateServerHost("[fe80::1]:1790")).toBe(true);
  expect(isPrivateServerHost("[fd7a::1]")).toBe(true);
  expect(isPrivateServerHost("[fc::1]")).toBe(false);
  expect(isPrivateServerHost("[fe8::1]")).toBe(false);
  expect(isPrivateServerHost("[2001:db8::1]")).toBe(false);
  expect(isPrivateServerHost("[::ffff:127.0.0.1]:1790")).toBe(true);
  expect(isPrivateServerHost("[::ffff:8.8.8.8]:1790")).toBe(false);
  expect(isPrivateServerHost("[64:ff9b::192.0.2.1]")).toBe(true);
  expect(isPrivateServerHost("172.15.255.255")).toBe(false);
  expect(isPrivateServerHost("172.16.0.1")).toBe(true);
  expect(isPrivateServerHost("172.31.255.255")).toBe(true);
  expect(isPrivateServerHost("172.32.0.1")).toBe(false);
  expect(isPrivateServerHost("100.63.255.255")).toBe(false);
  expect(isPrivateServerHost("100.64.0.1")).toBe(true);
  expect(isPrivateServerHost("100.127.255.255")).toBe(true);
  expect(isPrivateServerHost("100.128.0.1")).toBe(false);
  expect(isPrivateServerHost("192.168.1.20")).toBe(true);
  expect(isPrivateServerHost("my-mac.local")).toBe(true);
  expect(isPrivateServerHost("dohc.tail1234.ts.net")).toBe(false);
  expect(isPrivateServerHost("share.dohc.computer")).toBe(false);

  expect(agentLinkCloudWarning("https://share.dohc.computer/mcp/agent/w/w1")).toBeNull();
  expect(agentLinkCloudWarning("http://share.dohc.computer/mcp/agent/w/w1")).toContain(
    "HTTP instead of HTTPS",
  );
  expect(agentLinkCloudWarning("https://127.0.0.1:52153/mcp/agent/w/w1")).toContain(
    "local or private address",
  );
  expect(agentLinkCloudWarning("https://dohc.tail1234.ts.net/mcp/agent/w/w1")).toContain("Funnel");
});

it("defaults Add agent to Agent link when no local CLI is ready and the workspace syncs, waiting for account load", async () => {
  const personal = deferred<PersonalAgentsEvent>();
  bridgeMock.detectAgentTools.mockResolvedValueOnce({
    workingDirectory: "C:\\Work",
    tools: [],
  });
  bridgeMock.readPersonalAgents.mockReturnValueOnce(personal.promise);
  renderList();
  await openAdd();
  await waitFor(() => expect(runsWith("claude").textContent).toContain("Not found"));
  expect(runsWith("mcp").getAttribute("aria-checked")).toBe("false");
  expect(runsWith("link").getAttribute("aria-checked")).toBe("false");

  await act(async () => {
    personal.resolve({
      accounts: [
        {
          ...account(),
          host: "share.dohc.computer",
          agentLinkOrigin: "https://share.dohc.computer",
        },
      ],
    });
  });

  await waitFor(() => expect(runsWith("link").getAttribute("aria-checked")).toBe("true"));
  expect(screen.getByTestId("agent-add-sheet").contains(document.activeElement)).toBe(true);
  expect(sheet().getByTestId("agent-add-link-note").textContent).toContain(
    "Claude, ChatGPT, OpenClaw",
  );
  expect(sheet().queryByTestId("agent-add-link-private-note")).toBeNull();
});

it("opens the Add agent sheet once for each request, not again when Settings comes back to Agents", async () => {
  const request = { add: true } as const;
  const first = renderList({ openAgent: request });
  await userEvent.click(await sheet().findByRole("button", { name: "Cancel" }));
  expect(screen.queryByTestId("agent-add-sheet")).toBeNull();
  first.unmount();

  const again = renderList({ openAgent: request });
  await screen.findByTestId("agent-add");
  expect(screen.queryByTestId("agent-add-sheet")).toBeNull();
  again.rerender({ openAgent: { add: true } });
  await screen.findByTestId("agent-add-sheet");
});

it("opens a local settings agent immediately by id without waiting for personal agents to load", async () => {
  const pendingPersonal = deferred<PersonalAgentsEvent>();
  bridgeMock.readPersonalAgents.mockReturnValueOnce(pendingPersonal.promise);
  renderList({ openAgent: { agentId: "codex" } });
  const opened = await screen.findByTestId("agent-page");
  expect(opened.getAttribute("aria-label")).toBe("Codex");
});

it("keeps an early click or typed name on Add agent when account load finishes, and falls back to MCP when unsynced or when CLI resolves ready", async () => {
  const earlyClickPersonal = deferred<PersonalAgentsEvent>();
  bridgeMock.detectAgentTools.mockResolvedValueOnce({ workingDirectory: "C:\\Work", tools: [] });
  bridgeMock.readPersonalAgents.mockReturnValueOnce(earlyClickPersonal.promise);
  const first = renderList();
  await openAdd();
  await waitFor(() => expect(runsWith("claude").textContent).toContain("Not found"));
  await userEvent.click(runsWith("mcp"));
  await act(async () => {
    earlyClickPersonal.resolve({
      accounts: [
        {
          ...account(),
          host: "share.dohc.computer",
          agentLinkOrigin: "https://share.dohc.computer",
        },
      ],
    });
  });
  await waitFor(() => expect(runsWith("link").disabled).toBe(false));
  expect(runsWith("mcp").getAttribute("aria-checked")).toBe("true");
  expect(runsWith("link").getAttribute("aria-checked")).toBe("false");
  first.unmount();

  const typingPersonal = deferred<PersonalAgentsEvent>();
  bridgeMock.detectAgentTools.mockResolvedValueOnce({ workingDirectory: "C:\\Work", tools: [] });
  bridgeMock.readPersonalAgents.mockReturnValueOnce(typingPersonal.promise);
  const second = renderList();
  await openAdd();
  await waitFor(() => expect(runsWith("claude").textContent).toContain("Not found"));
  await userEvent.clear(sheet().getByTestId("agent-add-name"));
  await userEvent.type(sheet().getByTestId("agent-add-name"), "Helper");
  await act(async () => {
    typingPersonal.resolve({
      accounts: [
        {
          ...account(),
          host: "share.dohc.computer",
          agentLinkOrigin: "https://share.dohc.computer",
        },
      ],
    });
  });
  await waitFor(() => expect(runsWith("link").disabled).toBe(false));
  expect(runsWith("mcp").getAttribute("aria-checked")).toBe("true");
  expect((sheet().getByTestId("agent-add-name") as HTMLInputElement).value).toBe("Helper");
  second.unmount();

  const lateTools = deferred<AgentToolsResult>();
  bridgeMock.detectAgentTools.mockReturnValueOnce(lateTools.promise);
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({
    accounts: [
      {
        ...account(),
        host: "share.dohc.computer",
        agentLinkOrigin: "https://share.dohc.computer",
      },
    ],
  });
  const third = renderList();
  await openAdd();
  await waitFor(() => expect(runsWith("link").disabled).toBe(false));
  await act(async () => {
    lateTools.resolve({
      workingDirectory: "C:\\Work",
      tools: [
        {
          tool: "claude",
          probe: "detected",
          executable: "/bin/claude",
          version: "2.1.316",
          auth: "signed-in",
        },
      ],
    });
  });
  await waitFor(() => expect(runsWith("claude").getAttribute("aria-checked")).toBe("true"));
  third.unmount();

  const unsynced = account();
  bridgeMock.detectAgentTools.mockResolvedValueOnce({ workingDirectory: "C:\\Work", tools: [] });
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({
    accounts: [
      {
        ...unsynced,
        host: "share.dohc.computer",
        agentLinkOrigin: "https://share.dohc.computer",
        roster: { ...unsynced.roster!, workspaces: [] },
      },
    ],
  });
  renderList();
  await openAdd();
  await waitFor(() => expect(runsWith("mcp").getAttribute("aria-checked")).toBe("true"));
});

it("warns on Add agent for private hosts, guides local MCP when config is available, and hides paste steps when config is unavailable", async () => {
  const mcpConfig = {
    command: "dohc",
    args: ["mcp", "--workspace", "C:\\Work"],
    workspacePath: "C:\\Work",
    home: "C:\\Users\\Sam\\.dohc",
  };
  bridgeMock.detectAgentTools.mockResolvedValueOnce({
    workingDirectory: "C:\\Work",
    tools: [],
  });
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({
    accounts: [
      { ...account(), host: "127.0.0.1:52153", agentLinkOrigin: "http://127.0.0.1:52153" },
    ],
  });
  const first = renderList({ config: mcpConfig });
  await openAdd();
  await waitFor(() => expect(runsWith("link").getAttribute("aria-checked")).toBe("true"));
  expect(sheet().getByTestId("agent-add-link-private-note").textContent).toContain(
    "public HTTPS server",
  );
  first.unmount();

  bridgeMock.detectAgentTools.mockResolvedValueOnce({
    workingDirectory: "C:\\Work",
    tools: [],
  });
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({ accounts: [] });
  const second = renderList({ config: mcpConfig });
  await openAdd();
  await waitFor(() => expect(runsWith("mcp").getAttribute("aria-checked")).toBe("true"));
  expect(sheet().getByTestId("agent-add-mcp-note").textContent).toContain("Claude Desktop");
  expect(sheet().getByTestId("agent-add-mcp-note").textContent).not.toContain("OpenCode");
  expect(sheet().getByTestId("agent-add-mcp-note").textContent).toContain(
    "sign in to a server and sync this workspace",
  );
  second.unmount();

  bridgeMock.detectAgentTools.mockResolvedValueOnce({ workingDirectory: "C:\\Work", tools: [] });
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({ accounts: [] });
  const third = renderList({
    config: {
      unavailable: true,
      message: "Start dohc from its app folder to copy an MCP config.",
    },
  });
  await openAdd();
  await waitFor(() => expect(runsWith("mcp").getAttribute("aria-checked")).toBe("true"));
  expect(sheet().getByTestId("agent-add-mcp-note").textContent).not.toContain("Save the app's");
  await userEvent.click(sheet().getByRole("button", { name: "Cancel" }));
  await openAgent("Claude in Terminal");
  expect(page().queryByTestId("agent-mcp-note")).toBeNull();
  third.unmount();

  renderList({ config: mcpConfig });
  await openAgent("Claude in Terminal");
  await waitFor(() => expect(page().getByTestId("agent-mcp-note").textContent).toContain("Cursor"));
});

it("shows the outside-dohc disclosure and opened-pages reach wording on personal agent pages and reach sheets", async () => {
  await renderServer();
  await openAgent("Grok Bot");
  expect(page().getByTestId("personal-agent-reach-meanings").textContent).toContain(
    "pages you have opened in dohc where the server hosts them",
  );
  expect(page().getByTestId("personal-agent-outside-note").textContent).toBe(
    "Grok Bot runs outside dohc. dohc limits what it reaches here, not what it does elsewhere.",
  );
  await userEvent.click(page().getByRole("button", { name: "Change what Grok Bot can reach" }));
  const dialog = within(screen.getByRole("dialog", { name: "Change what Grok Bot can reach" }));
  expect(dialog.getByTestId("personal-agent-reach-outside-note").textContent).toBe(
    "Grok Bot runs outside dohc. dohc limits what it reaches here, not what it does elsewhere.",
  );
});

it("defaults Allow CLI and MCP direct messages to off and saves opt-in toggle changes", async () => {
  const onSave = vi.fn(async (settings: DesktopUserSettings) => ({
    settings,
    source: "stored" as const,
  }));
  renderList({ onSave });
  const row = await screen.findByTestId("settings-row-allow-direct-message-tools");
  const toggle = within(row).getByRole("switch", { name: "Allow CLI and MCP direct messages" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await userEvent.click(toggle);
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ allowDirectMessageTools: true }));
});
