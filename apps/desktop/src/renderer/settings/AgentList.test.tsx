// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type AgentToolsResult } from "../../agents/agentToolCatalog";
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

let _pausedListener: ((event: ChatDispatchPausedEvent) => void) | null = null;
let _listeningListener: ((event: AgentsListeningEvent) => void) | null = null;

let _personalListener: ((event: PersonalAgentsEvent) => void) | null = null;
const bridgeMock = {
  issueAgentSecret: vi.fn(async (_payload: { agentId: string }) => ({ secret: "c".repeat(64) })),
  readAgentSecrets: vi.fn(async (_payload: object) => ({ agentIds: ["terminal"] as string[] })),
  getUserSettings: vi.fn(async (): Promise<DesktopUserSettingsResult> => ({
    settings: SETTINGS,
    source: "stored",
  })),
  setUserSettings: vi.fn(
    async (payload: {
      settings: DesktopUserSettings;
      base: DesktopUserSettings;
    }): Promise<DesktopUserSettingsResult> => ({ settings: payload.settings, source: "stored" }),
  ),
  readChatDispatchPaused: vi.fn(async () => ({ paused: false })),
  onChatDispatchPaused: vi.fn((listener: (event: ChatDispatchPausedEvent) => void) => {
    _pausedListener = listener;
    return () => {
      _pausedListener = null;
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
    _personalListener = listener;
    return () => {
      _personalListener = null;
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
const readSettings = bridgeMock.getUserSettings.getMockImplementation()!;
const selfTest = bridgeMock.runnerSelfTest.getMockImplementation()!;
beforeEach(() => {
  vi.clearAllMocks();
  bridgeMock.getUserSettings.mockImplementation(readSettings);
  bridgeMock.runnerSelfTest.mockImplementation(selfTest);
  bridgeMock.detectAgentTools.mockImplementation(detectTools);
  bridgeMock.listAgentToolThreads.mockImplementation(listThreads);
  _pausedListener = null;
  _listeningListener = null;
  _personalListener = null;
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

async function openAgent(name: string) {
  const open = screen.queryByTestId("agent-page");
  if (open?.getAttribute("aria-label") === name) return page();
  if (open) await userEvent.click(screen.getByTestId("agent-back"));
  await userEvent.click(row(name));
  return page();
}
async function removeAgent(name: string) {
  await openAgent(name);
  await userEvent.click(page().getByRole("button", { name: `Remove ${name}` }));
}

const sheet = () => within(screen.getByTestId("agent-add-sheet"));
const runsWith = (id: "claude" | "codex" | "mcp" | "link") =>
  screen.getByTestId<HTMLButtonElement>(`agent-runs-with-${id}`);
async function openAdd() {
  await userEvent.click(screen.getByRole("button", { name: "Add agent" }));
  return sheet();
}
async function addAgent(id: "claude" | "codex" | "mcp") {
  await openAdd();
  if (id === "claude" || id === "codex") await within(runsWith(id)).findByText("Ready");
  await userEvent.click(runsWith(id));
  if (id === "claude" || id === "codex")
    await userEvent.click(sheet().getByRole("button", { name: "Next" }));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
}

it("moves the Runs with choice by keyboard, skipping missing tools and keeping the name", async () => {
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({ accounts: [account()] });
  const { onSave } = renderList();
  const form = await openAdd();
  await within(runsWith("codex")).findByText("Ready");
  const name = () => form.getByRole<HTMLInputElement>("textbox", { name: "Name" });
  await userEvent.clear(name());
  await userEvent.click(form.getByRole("button", { name: "Next" }));
  expect(document.activeElement).toBe(name());
  expect(form.getByRole("alert").textContent).toContain("Enter an agent name.");
  await userEvent.type(name(), "Garden helper");
  runsWith("codex").focus();
  await userEvent.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(form.getByTestId("agent-runs-with-t3-code"));
  await userEvent.keyboard("{End}");
  expect(document.activeElement).toBe(runsWith("link"));
  expect(form.queryByRole("textbox", { name: "Name" })).toBeNull();
  await userEvent.keyboard("{ArrowLeft}");
  expect(document.activeElement).toBe(runsWith("mcp"));
  expect(runsWith("mcp").getAttribute("aria-checked")).toBe("true");
  expect(name().value).toBe("Garden helper");
  const group = form.getByRole("radiogroup", { name: "Runs with" });
  expect(
    within(group)
      .getAllByRole("radio")
      .filter((radio) => radio.tabIndex === 0),
  ).toEqual([runsWith("mcp")]);
  await userEvent.keyboard("{Home}");
  expect(document.activeElement).toBe(runsWith("codex"));
  expect(onSave).not.toHaveBeenCalled();
});

it("toggles Commands directly with explicit allowShell: false and defaults new Claude/OpenCode agents to allowShell: true", async () => {
  bridgeMock.detectAgentTools.mockResolvedValue({
    workingDirectory: "C:\\Work",
    tools: [
      {
        tool: "claude",
        executable: "C:\\Tools\\claude.exe",
        version: "2.1.320",
        auth: "signed-in",
        probe: "detected",
      },
      {
        tool: "codex",
        executable: "C:\\Tools\\codex.exe",
        version: "0.98",
        auth: "signed-in",
        probe: "detected",
      },
    ],
  });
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
  expect(screen.queryByTestId("allow-shell-dialog")).toBeNull();
  expect(onSave.mock.calls.at(-1)![0].agents.ada).toEqual({ ...ada, allowShell: true });
  rerender({
    settings: {
      ...SETTINGS,
      agents: { ada: { ...ada, allowShell: true }, codex: SETTINGS.agents.codex! },
    },
  });
  await userEvent.click(commands());
  expect(screen.queryByTestId("allow-shell-dialog")).toBeNull();
  expect(onSave.mock.calls.at(-1)![0].agents.ada).toEqual({ ...ada, allowShell: false });
  await openAgent("Codex");
  expect(page().queryByRole("switch", { name: "Let Codex run any command" })).toBeNull();

  // Newly added Claude Code agent defaults to allowShell: true.
  await userEvent.click(screen.getByTestId("agent-back"));
  await addAgent("claude");
  const added = Object.values(onSave.mock.calls.at(-1)![0].agents).find(
    (entry) => entry.name === "Claude Code",
  );
  expect(added?.allowShell).toBe(true);
});

it("asks to reconnect an agent you run until its config is copied with a secret", async () => {
  bridgeMock.readAgentSecrets.mockResolvedValueOnce({ agentIds: [] });
  renderList({
    config: { command: "dohc-mcp", args: [], workspacePath: "C:\\Work", home: "C:\\State" },
  });
  await waitFor(() =>
    expect(row("Claude in Terminal").textContent).toContain("Reconnect: copy its config again"),
  );
  expect(row("Claude Code").textContent).not.toContain("Reconnect");

  const page = await openAgent("Claude in Terminal");
  await userEvent.click(page.getByTestId("mcp-config-copy"));
  await waitFor(() =>
    expect(bridgeMock.issueAgentSecret).toHaveBeenCalledWith({ agentId: "terminal" }),
  );
  await userEvent.click(screen.getByTestId("agent-back"));
  await waitFor(() => expect(row("Claude in Terminal").textContent).not.toContain("Reconnect"));
});

it("registers an external MCP agent when copying its config with refreshed settings and custom name", async () => {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  let current = SETTINGS;
  const onSave = vi.fn(
    async (next: DesktopUserSettings): Promise<DesktopUserSettingsResult | null> => {
      current = next;
      view.rerender({ settings: current });
      return { settings: current, source: "stored" };
    },
  );
  const view = renderList({
    settings: current,
    onSave,
    config: {
      command: "dohc-mcp",
      args: ["--workspace", "C:\\Work"],
      workspacePath: "C:\\Work",
      home: "C:\\State",
    },
  });

  // Custom-named MCP agent: copy registers once, keeps custom name in summary, Done closes cleanly.
  await userEvent.click(screen.getByRole("button", { name: "Add agent" }));
  let form = within(screen.getByTestId("agent-add-sheet"));
  await userEvent.click(form.getByTestId("agent-runs-with-mcp"));
  const nameInput = form.getByTestId("agent-add-name");
  await userEvent.clear(nameInput);
  await userEvent.type(nameInput, "My Cursor");
  await userEvent.click(form.getByTestId("agent-add-next"));
  await userEvent.click(form.getByTestId("agent-add-config-copy"));
  await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining('"--agent-id"'));
  // The config carries the secret main made for the agent just saved.
  const savedId = Object.keys(onSave.mock.calls[0]![0].agents).find(
    (id) => !(id in SETTINGS.agents),
  );
  expect(bridgeMock.issueAgentSecret).toHaveBeenCalledWith({ agentId: savedId });
  expect(writeText).toHaveBeenCalledWith(
    expect.stringContaining(`"DOHC_AGENT_SECRET": "${"c".repeat(64)}"`),
  );
  expect(form.getByTestId("mcp-config").textContent).toContain("c".repeat(64));
  // Copying again, as for a second workspace, makes another secret for the same agent.
  bridgeMock.issueAgentSecret.mockResolvedValueOnce({ secret: "d".repeat(64) });
  await userEvent.click(form.getByTestId("agent-add-config-copy"));
  await waitFor(() =>
    expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("d".repeat(64))),
  );
  expect(bridgeMock.issueAgentSecret).toHaveBeenLastCalledWith({ agentId: savedId });
  expect(onSave).toHaveBeenCalledTimes(1);
  expect(form.getByTestId("agent-add-summary-name").textContent).toBe("My Cursor");
  expect(form.getByTestId("agent-add-confirm").textContent).toBe("Done");
  await userEvent.click(form.getByTestId("agent-add-confirm"));
  await waitFor(() => expect(screen.queryByTestId("agent-add-sheet")).toBeNull());
  expect(onSave).toHaveBeenCalledTimes(1);

  // Default-named MCP agent: summary stays "Agent" instead of flipping to "Agent 2".
  await userEvent.click(screen.getByRole("button", { name: "Add agent" }));
  form = within(screen.getByTestId("agent-add-sheet"));
  await userEvent.click(form.getByTestId("agent-runs-with-mcp"));
  await userEvent.click(form.getByTestId("agent-add-next"));
  // A secret that fails leaves the agent added once; copying again makes one.
  bridgeMock.issueAgentSecret.mockRejectedValueOnce(new Error("disk full"));
  await userEvent.click(form.getByTestId("agent-add-config-copy"));
  await waitFor(() => expect(bridgeMock.issueAgentSecret).toHaveBeenCalledTimes(3));
  await userEvent.click(form.getByTestId("agent-add-config-copy"));
  await waitFor(() => expect(bridgeMock.issueAgentSecret).toHaveBeenCalledTimes(4));
  expect(onSave).toHaveBeenCalledTimes(2);
  expect(form.getByTestId("agent-add-summary-name").textContent).toBe("Agent");
  await userEvent.click(form.getByTestId("agent-add-confirm"));
  await waitFor(() => expect(screen.queryByTestId("agent-add-sheet")).toBeNull());
  expect(onSave).toHaveBeenCalledTimes(2);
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

const BUSY: RunnerSelfTestResult = {
  ok: false,
  busy: true,
  detail: "An agent is already active in this workspace.",
};

it("skips the check after Add quietly when another agent holds the workspace", async () => {
  bridgeMock.runnerSelfTest.mockResolvedValue(BUSY);
  const { onSave, onError, rerender } = renderList();
  // The added agent stays listed, so a failed check would be reported.
  onSave.mockImplementation(async (settings) => {
    bridgeMock.getUserSettings.mockResolvedValue({ settings, source: "stored" });
    return { settings, source: "stored" };
  });
  await addAgent("codex");
  await waitFor(() => expect(bridgeMock.runnerSelfTest).toHaveBeenCalledOnce());
  const saved = onSave.mock.calls[0]![0];
  const added = Object.keys(saved.agents).find((id) => !Object.hasOwn(SETTINGS.agents, id))!;
  expect(bridgeMock.runnerSelfTest).toHaveBeenCalledWith({ workspaceId: "ws-1", agentId: added });
  rerender({ settings: saved });
  const agentPage = await openAgent(saved.agents[added]!.name);
  await waitFor(() =>
    expect(agentPage.getByTestId("agent-check-state").textContent).toContain("Not checked"),
  );
  expect(agentPage.getByTestId("agent-check").textContent).toBe("Send test");
  expect(onError).not.toHaveBeenCalled();
});

it("says Send test didn't run, not that the agent didn't reply, when another agent holds the workspace", async () => {
  bridgeMock.runnerSelfTest.mockResolvedValueOnce({ ok: true, detail: "Replied." });
  bridgeMock.runnerSelfTest.mockResolvedValue(BUSY);
  const { onError } = renderList();
  const agentPage = await openAgent("Codex");
  await userEvent.click(agentPage.getByTestId("agent-check"));
  await waitFor(() =>
    expect(agentPage.getByTestId("agent-check-state").textContent).toMatch(/Replied in \d+ s/),
  );
  await userEvent.click(agentPage.getByTestId("agent-check"));
  await waitFor(() =>
    expect(onError).toHaveBeenCalledWith(
      "dohc could not check Codex.",
      undefined,
      expect.any(Function),
      [["Cause", BUSY.detail]],
      expect.anything(),
    ),
  );
  expect(onError).not.toHaveBeenCalledWith(
    expect.stringContaining("did not reply"),
    expect.anything(),
    expect.anything(),
    expect.anything(),
    expect.anything(),
  );
  // Nothing ran, so the page keeps the last check's result.
  await waitFor(() =>
    expect(agentPage.getByTestId("agent-check")).not.toHaveProperty("disabled", true),
  );
  expect(agentPage.getByTestId("agent-check-state").textContent).toMatch(/Replied in \d+ s/);
});

it("shows the check after Add as still running when Settings opens again, and holds Send test until it replies", async () => {
  const firstCheck = deferred<RunnerSelfTestResult>();
  bridgeMock.runnerSelfTest.mockReturnValueOnce(firstCheck.promise);
  let saved = SETTINGS;
  const onSave = vi.fn(async (settings: DesktopUserSettings) => {
    saved = settings;
    bridgeMock.getUserSettings.mockResolvedValue({ settings, source: "stored" });
    return { settings, source: "stored" as const };
  });
  // Settings closes and opens again inside the same visit to the workspace.
  const settingsSheet = (open: boolean) => (
    <WorkspaceSessionProvider workspaceId="ws-1">
      {open ? (
        <AgentList
          workspaceId="ws-1"
          workspaceName="Trip"
          settings={saved}
          config={null}
          sessionRecorderOn
          onSave={onSave}
          onOrder={vi.fn(async () => true)}
          onError={vi.fn()}
          onNotice={vi.fn()}
          onOpenSettingsFile={vi.fn()}
        />
      ) : null}
    </WorkspaceSessionProvider>
  );
  const { rerender } = render(settingsSheet(true));
  await addAgent("codex");
  await waitFor(() => expect(bridgeMock.runnerSelfTest).toHaveBeenCalledOnce());
  rerender(settingsSheet(false));
  rerender(settingsSheet(true));

  const added = Object.keys(saved.agents).find((id) => !Object.hasOwn(SETTINGS.agents, id))!;
  const agentPage = await openAgent(saved.agents[added]!.name);
  expect(agentPage.getByTestId("agent-check-state").textContent).toContain("Checking…");
  expect(agentPage.getByTestId<HTMLButtonElement>("agent-check").disabled).toBe(true);

  firstCheck.resolve({ ok: true, detail: "Runner self-test passed." });
  await waitFor(() =>
    expect(agentPage.getByTestId("agent-check-state").textContent).toMatch(/Replied in \d+ s/),
  );
  expect(agentPage.getByTestId<HTMLButtonElement>("agent-check").disabled).toBe(false);
  expect(bridgeMock.runnerSelfTest).toHaveBeenCalledOnce();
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

it("removes a signed-in personal agent in one step with confirmation and Undo", async () => {
  const onNotice = vi.fn();
  bridgeMock.readPersonalAgents.mockResolvedValueOnce({ accounts: [account([GROK, NOVA])] });
  renderList({ onNotice });
  await waitFor(() => expect(personalIds()).toContain(GROK_ID));
  await openAgent("Grok Bot");

  await userEvent.click(page().getByTestId("agent-menu"));
  await userEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
  const dialog = screen.getByTestId("personal-agent-remove-dialog");
  expect(dialog.textContent).toContain("signs out right away");
  expect(dialog.textContent).toContain("Undo brings it back signed out");
  expect(bridgeMock.changePersonalAgent).not.toHaveBeenCalled();

  await userEvent.click(screen.getByTestId("personal-agent-remove-confirm"));
  await waitFor(() =>
    expect(bridgeMock.changePersonalAgent).toHaveBeenCalledExactlyOnceWith({
      accountKey: ACCOUNT_KEY,
      agentId: GROK_ID,
      change: { kind: "remove" },
      what: "remove Grok Bot",
    }),
  );
  expect(onNotice).toHaveBeenCalledWith(
    "Removed Grok Bot. Undo brings it back signed out.",
    expect.any(Function),
  );
});

const failedCodex: AgentToolsResult = {
  workingDirectory: "C:\\Work",
  tools: [
    {
      tool: "codex",
      executable: "C:\\Tools\\codex.exe",
      version: null,
      auth: "unknown",
      probe: "failed",
    },
  ],
};

it("goes back to the Room after adding an agent from the Room", async () => {
  const onBackToRoom = vi.fn();
  renderList({ openAgent: { add: true, onBackToRoom } });
  await within(runsWith("codex")).findByText("Ready");
  await userEvent.click(runsWith("codex"));
  await userEvent.click(sheet().getByRole("button", { name: "Next" }));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  await waitFor(() => expect(onBackToRoom).toHaveBeenCalledWith(true));
  expect(screen.queryByTestId("agent-add-sheet")).toBeNull();
});

it("says a tool dohc could not check is unchecked, not out of date", async () => {
  bridgeMock.detectAgentTools.mockResolvedValue(failedCodex);
  renderList();
  await openAdd();
  await within(runsWith("codex")).findByText("Could not check");
  expect(within(runsWith("codex")).queryByText("Update first")).toBeNull();
});

it("checks the tools again and picks one that is now ready", async () => {
  bridgeMock.detectAgentTools.mockResolvedValueOnce(failedCodex);
  renderList();
  const form = await openAdd();
  await within(runsWith("codex")).findByText("Could not check");
  expect(runsWith("codex").getAttribute("aria-checked")).toBe("false");
  await userEvent.click(form.getByRole("button", { name: "Check again" }));
  await within(runsWith("codex")).findByText("Ready");
  expect(bridgeMock.detectAgentTools).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(runsWith("codex").getAttribute("aria-checked")).toBe("true"));
});

it("skips a second automatic check quietly when an earlier check is still running in the panel", async () => {
  const firstCheck = deferred<{ ok: boolean; detail: string }>();
  bridgeMock.runnerSelfTest.mockReturnValueOnce(firstCheck.promise);
  const onError = vi.fn();
  renderList({ onError });
  await openAdd();
  await within(runsWith("codex")).findByText("Ready");
  await userEvent.click(runsWith("codex"));
  await userEvent.click(sheet().getByRole("button", { name: "Next" }));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  await waitFor(() => expect(bridgeMock.runnerSelfTest).toHaveBeenCalledTimes(1));

  await openAdd();
  await within(runsWith("codex")).findByText("Ready");
  await userEvent.click(runsWith("codex"));
  await userEvent.click(sheet().getByRole("button", { name: "Next" }));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  await waitFor(() => expect(screen.queryByTestId("agent-add-sheet")).toBeNull());
  expect(onError).not.toHaveBeenCalled();
  expect(bridgeMock.runnerSelfTest).toHaveBeenCalledTimes(1);

  firstCheck.resolve({ ok: true, detail: "Replied." });
  await waitFor(() => expect(onError).not.toHaveBeenCalled());
});
