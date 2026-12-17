// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentToolsResult } from "../../agents/agentToolCatalog";
import type {
  AgentsListeningEvent,
  PersonalAgentsEvent,
  T3CodeAccess,
  T3CodeConnectionState,
  T3CodeModelChoice,
  T3CodeModelList,
  T3CodeProjectList,
  T3CodeThreadPage,
} from "../../ipc/bridgeContract";
import {
  DEFAULT_USER_SETTINGS,
  type AgentSettings,
  type DesktopUserSettings,
  type DesktopUserSettingsResult,
} from "../../settings/userSettings";
import { testAgent } from "../../testing/agentSettings";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { AgentList } from "./AgentList";

const SIGNED_IN: T3CodeConnectionState = {
  canKeep: true,
  signedInUntilMs: Date.UTC(2099, 11, 13, 12),
  access: null,
  canAllowHere: false,
};
const thread = (id: string, title: string, status: string | null = null) => ({
  id,
  title,
  status,
  updatedAt: "2026-11-01T00:00:00.000Z",
});
const onePage = (...threads: T3CodeThreadPage["threads"]): T3CodeThreadPage => ({
  threads,
  nextCursor: null,
});

type ThreadsPayload = { projectId: string; titleContains?: string; cursor?: number };
const bridgeMock = {
  getUserSettings: vi.fn(async (): Promise<DesktopUserSettingsResult> => ({
    settings: SETTINGS,
    source: "stored",
  })),
  readChatDispatchPaused: vi.fn(async () => ({ paused: false })),
  onChatDispatchPaused: vi.fn(() => () => {}),
  listChatChannels: vi.fn(async () => ({ channels: [], fileThreads: [] })),
  readAgentsListening: vi.fn(async (): Promise<AgentsListeningEvent> => ({ agentIds: [] })),
  onAgentsListening: vi.fn(() => () => {}),
  readPersonalAgents: vi.fn(async (): Promise<PersonalAgentsEvent> => ({ accounts: [] })),
  onPersonalAgents: vi.fn(() => () => {}),
  detectAgentTools: vi.fn(async (): Promise<AgentToolsResult> => ({
    workingDirectory: "C:\\Work",
    tools: [],
  })),
  readT3CodeConnection: vi.fn(async (): Promise<T3CodeConnectionState> => SIGNED_IN),
  allowDohcInT3Code: vi.fn(
    async (_payload: { access: T3CodeAccess | null }): Promise<T3CodeConnectionState> => SIGNED_IN,
  ),
  cancelAllowDohcInT3Code: vi.fn(async () => undefined),
  listT3CodeProjects: vi.fn(async (): Promise<T3CodeProjectList> => ({
    projects: [
      { id: "p-dohc", title: "dohc" },
      { id: "p-garage", title: "garage" },
    ],
  })),
  listT3CodeModels: vi.fn(async (): Promise<T3CodeModelList> => ({
    providers: [
      {
        instanceId: "codex",
        name: "Codex",
        models: [{ id: "gpt-6.2-sol", name: "gpt-6.2-sol" }],
      },
      {
        instanceId: "claudeAgent",
        name: "Claude",
        models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5" }],
      },
      {
        instanceId: "antigravity",
        name: "Antigravity",
        models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5" }],
      },
    ],
  })),
  listT3CodeThreads: vi.fn(async (_payload: ThreadsPayload): Promise<T3CodeThreadPage> =>
    onePage(thread("t-chief", "Chief of Staff: dohc", "Working"), thread("t-issue", "Issue owner")),
  ),
  startT3CodeThread: vi.fn(
    async (_payload: {
      projectId: string;
      title: string;
      requestId: string;
      model?: T3CodeModelChoice;
    }): Promise<{ threadId: string }> => ({ threadId: "t-new" }),
  ),
  readyAgentThread: vi.fn(
    async (_payload: {
      workspaceId: string;
      agentId: string;
      name: string;
      threadId: string;
    }): Promise<void> => undefined,
  ),
  readAgentThread: vi.fn(
    async (_payload: {
      workspaceId: string;
      agentId: string;
    }): Promise<
      { threadId: string; title: string; closed: boolean } | { threadId: string; problem: string }
    > => ({
      threadId: "t-chief",
      title: "Chief of Staff: dohc",
      closed: false,
    }),
  ),
  openAgentThread: vi.fn(
    async (_payload: { workspaceId: string; agentId: string }): Promise<void> => undefined,
  ),
  changeAgentThread: vi.fn(
    async (_payload: { workspaceId: string; agentId: string; threadId: string }): Promise<void> =>
      undefined,
  ),
  setAgentThreadWorkspace: vi.fn(
    async (_payload: { workspaceId: string; agentId: string; on: boolean }): Promise<void> =>
      undefined,
  ),
};
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

const SETTINGS: DesktopUserSettings = {
  ...DEFAULT_USER_SETTINGS,
  agents: { default: testAgent({ name: "Claude Code" }) },
};
const { launch: _launch, ...withoutLaunch } = testAgent({ name: "Chief of Staff", hue: "plum" });
const CHIEF: AgentSettings = {
  ...withoutLaunch,
  thread: { tool: "t3-code", id: "t-chief" },
  workspaces: ["ws-1"],
};
const WITH_CHIEF: DesktopUserSettings = {
  ...SETTINGS,
  agents: { ...SETTINGS.agents, "t3-code": CHIEF },
};

beforeEach(() => {
  vi.clearAllMocks();
  // A test that fails before it uses up an answer it queued must not hand it to the next test.
  bridgeMock.readT3CodeConnection.mockReset();
  bridgeMock.allowDohcInT3Code.mockReset();
  bridgeMock.changeAgentThread.mockReset();
  bridgeMock.setAgentThreadWorkspace.mockReset();
  bridgeMock.startT3CodeThread.mockReset();
  bridgeMock.startT3CodeThread.mockResolvedValue({ threadId: "t-new" });
});
afterEach(cleanup);

// The switch for the workspace the window shows, on the page of an agent with a thread.
const workspaceSwitch = (page: ReturnType<typeof within>) =>
  page.getByRole("switch", { name: "Forward messages from this workspace to Chief of Staff" });

function renderList(settings: DesktopUserSettings = SETTINGS) {
  const onSave = vi.fn(
    async (next: DesktopUserSettings): Promise<DesktopUserSettingsResult | null> => ({
      settings: next,
      source: "stored",
    }),
  );
  const onError = vi.fn();
  const list = (current: DesktopUserSettings, workspaceId = "ws-1") => (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <AgentList
        workspaceId={workspaceId}
        workspaceName="Trip"
        settings={current}
        config={null}
        sessionRecorderOn
        onSave={onSave}
        onOrder={async () => true}
        onError={onError}
        onOpenSettingsFile={() => undefined}
      />
    </WorkspaceSessionProvider>
  );
  const { rerender } = render(list(settings));
  return {
    onSave,
    onError,
    rerender: (next: DesktopUserSettings, workspaceId?: string) =>
      rerender(list(next, workspaceId)),
  };
}

const sheet = () => within(screen.getByTestId("agent-add-sheet"));
const nameField = () => sheet().getByRole<HTMLInputElement>("textbox", { name: "Name" });
async function chooseT3Code(name?: string) {
  await userEvent.click(screen.getByRole("button", { name: "Add agent" }));
  if (name !== undefined) {
    await userEvent.clear(nameField());
    await userEvent.type(nameField(), name);
  }
  await userEvent.click(screen.getByTestId("agent-runs-with-t3-code"));
  await userEvent.click(sheet().getByRole("button", { name: "Next" }));
}

it("offers no Add when this computer cannot encrypt dohc's sign-in to T3 Code", async () => {
  bridgeMock.readT3CodeConnection.mockResolvedValueOnce({
    canKeep: false,
    signedInUntilMs: null,
    access: null,
    canAllowHere: false,
  });
  renderList();
  await chooseT3Code();
  expect((await sheet().findByTestId("t3-code-cannot-keep")).textContent).toBe(
    "This computer cannot encrypt the sign-in, so dohc cannot connect to T3 Code.",
  );
  expect(screen.queryByTestId("agent-add-confirm")).toBeNull();
  expect(screen.queryByTestId("t3-code-allow-start")).toBeNull();
  expect(bridgeMock.listT3CodeProjects).not.toHaveBeenCalled();
});

const withChief = (fields: Partial<AgentSettings>): DesktopUserSettings => ({
  ...WITH_CHIEF,
  agents: { ...SETTINGS.agents, "t3-code": { ...CHIEF, ...fields } },
});
async function openChiefPage(settings: DesktopUserSettings = WITH_CHIEF) {
  const rendered = renderList(settings);
  await userEvent.click(screen.getByRole("button", { name: "Chief of Staff" }));
  const page = within(screen.getByTestId("agent-page"));
  return { ...rendered, page, row: within(page.getByTestId("agent-page-thread")) };
}

const allowedHere = (access: T3CodeAccess | null): T3CodeConnectionState => ({
  ...SIGNED_IN,
  access,
  canAllowHere: true,
});

it("changes nothing for an answer that comes after the window changed workspaces", async () => {
  bridgeMock.readT3CodeConnection.mockResolvedValue(allowedHere("auto"));
  const allowing = deferred<T3CodeConnectionState>();
  bridgeMock.allowDohcInT3Code.mockReturnValueOnce(allowing.promise);
  const both = withChief({ workspaces: ["ws-1", "ws-2"] });
  const { page, rerender, onError } = await openChiefPage(both);
  await page.findByText(/^Allowed with Auto until /);
  await userEvent.click(page.getByRole("button", { name: "Allow again" }));
  await userEvent.click(page.getByRole("radio", { name: "Full access" }));
  await userEvent.click(page.getByRole("button", { name: "Allow with Full access" }));

  rerender(both, "ws-2");
  expect(bridgeMock.cancelAllowDohcInT3Code).toHaveBeenCalledOnce();
  await act(async () => allowing.resolve(allowedHere("full-access")));
  // The other workspace's page says what dohc read for it, not the late answer.
  const shown = within(screen.getByTestId("agent-page"));
  expect(await shown.findByText(/^Allowed with Auto until /)).toBeTruthy();
  expect(shown.queryByText(/Full access until/)).toBeNull();
  expect(onError).not.toHaveBeenCalled();
});

// An agent's thread gets a workspace's messages only once the person turns
// that workspace on (ADR 0016). Here the agent forwards from ws-2, and the
// window shows ws-1.
const ELSEWHERE = withChief({ workspaces: ["ws-2"] });
const askDialog = () => within(screen.getByTestId("agent-workspace-dialog"));
const askConfirm = () => screen.getByTestId<HTMLButtonElement>("agent-workspace-confirm");
// The page of an agent in a workspace it may not forward from, which has no Thread row.
async function openChiefPageIn(settings: DesktopUserSettings) {
  const rendered = renderList(settings);
  await userEvent.click(screen.getByRole("button", { name: "Chief of Staff" }));
  return { ...rendered, page: within(screen.getByTestId("agent-page")) };
}
// The same page with the ask open.
async function openAsk(settings: DesktopUserSettings = ELSEWHERE) {
  const opened = await openChiefPageIn(settings);
  const turnOn = workspaceSwitch(opened.page);
  await userEvent.click(turnOn);
  return { ...opened, turnOn };
}

it("asks before a workspace's messages go to the thread, and says what the thread then holds", async () => {
  const { page, turnOn, onSave } = await openAsk();
  const dialog = screen.getByRole("dialog", {
    name: "Forward messages from Trip to Chief of Staff?",
  });
  const holds =
    "dohc will forward messages from this workspace to Chief of Staff's thread, which also holds messages from 1 other workspace.";
  const appears =
    "What the thread learns in one workspace can appear in what it posts in another, where other people can read it.";
  expect(askDialog().getByText(holds)).toBeTruthy();
  expect(askDialog().getByText(appears)).toBeTruthy();
  // A screen reader reads both sentences after the title.
  expect(document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent).toBe(
    holds + appears,
  );
  expect(askConfirm().textContent).toBe("Forward from this workspace");
  expect(document.activeElement).toBe(askConfirm());
  // Nothing has taken effect.
  expect(bridgeMock.setAgentThreadWorkspace).not.toHaveBeenCalled();
  expect(onSave).not.toHaveBeenCalled();
  expect(turnOn.getAttribute("aria-checked")).toBe("false");

  await userEvent.click(askDialog().getByRole("button", { name: "Cancel" }));
  expect(screen.queryByTestId("agent-workspace-dialog")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(turnOn));
  expect(workspaceSwitch(page).getAttribute("aria-checked")).toBe("false");
  expect(bridgeMock.setAgentThreadWorkspace).not.toHaveBeenCalled();
  expect(onSave).not.toHaveBeenCalled();
  expect(bridgeMock.readAgentThread).not.toHaveBeenCalled();
});

it("cannot submit a previous thread while a different search is pending", async () => {
  bridgeMock.readT3CodeConnection.mockResolvedValue(SIGNED_IN);
  renderList();
  await chooseT3Code();
  await userEvent.click((await screen.findAllByTestId("t3-code-thread"))[0]!);
  fireEvent.change(screen.getByTestId("t3-code-thread-search"), { target: { value: "Issue" } });
  fireEvent.submit(screen.getByTestId("agent-add-sheet"));
  expect(bridgeMock.readyAgentThread).not.toHaveBeenCalled();
});

it("leaves a slow thread launch behind when switching workspaces", async () => {
  bridgeMock.readT3CodeConnection.mockResolvedValue(SIGNED_IN);
  const launch = deferred<{ threadId: string }>();
  bridgeMock.startT3CodeThread.mockReturnValueOnce(launch.promise);
  const list = renderList();
  await chooseT3Code();
  await userEvent.click(await screen.findByTestId("t3-code-new-thread"));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  expect(bridgeMock.startT3CodeThread).toHaveBeenCalledOnce();
  list.rerender(SETTINGS, "ws-2");
  await act(async () => launch.resolve({ threadId: "t-new" }));
  expect(bridgeMock.readyAgentThread).not.toHaveBeenCalled();
  expect(list.onSave).not.toHaveBeenCalled();
  expect(screen.queryByTestId("agent-add-sheet")).toBeNull();
});

it("retries a failed save without creating or introducing the same thread twice", async () => {
  bridgeMock.readT3CodeConnection.mockResolvedValue(SIGNED_IN);
  const list = renderList();
  list.onSave.mockResolvedValueOnce(null);
  await chooseT3Code();
  await userEvent.click(await screen.findByTestId("t3-code-new-thread"));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  expect(list.onSave).toHaveBeenCalledTimes(2);
  expect(bridgeMock.startT3CodeThread).toHaveBeenCalledOnce();
  expect(bridgeMock.readyAgentThread).toHaveBeenCalledOnce();
});

it("keeps the chosen model for a new thread when switching projects", async () => {
  bridgeMock.readT3CodeConnection.mockResolvedValue(SIGNED_IN);
  renderList();
  await chooseT3Code();
  await userEvent.click(await screen.findByTestId("t3-code-new-thread"));
  await userEvent.selectOptions(await screen.findByTestId("t3-code-model"), "gpt-6.2-sol");
  await userEvent.selectOptions(screen.getByTestId("t3-code-project"), "p-garage");
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  expect(bridgeMock.startT3CodeThread).toHaveBeenCalledWith({
    title: "T3 Code",
    projectId: "p-garage",
    requestId: expect.any(String),
    model: { instanceId: "codex", model: "gpt-6.2-sol" },
  });
});

it("saves against current settings after one introduction even when submitted twice", async () => {
  bridgeMock.readT3CodeConnection.mockResolvedValue(SIGNED_IN);
  const intro = deferred<void>();
  bridgeMock.readyAgentThread.mockReturnValueOnce(intro.promise);
  const list = renderList();
  await chooseT3Code();
  await userEvent.click((await screen.findAllByTestId("t3-code-thread"))[0]!);
  const form = screen.getByTestId("agent-add-sheet");
  act(() => {
    fireEvent.submit(form);
    fireEvent.submit(form);
  });
  expect(bridgeMock.readyAgentThread).toHaveBeenCalledOnce();
  const appearance = { ...SETTINGS.appearance, zoomLevel: 2 };
  list.rerender({ ...SETTINGS, appearance });
  await act(async () => intro.resolve());
  expect(list.onSave).toHaveBeenCalledOnce();
  expect(list.onSave.mock.calls[0]?.[0].appearance).toEqual(appearance);
});

it("asks again after T3 Code revokes access while listing projects", async () => {
  bridgeMock.readT3CodeConnection
    .mockResolvedValueOnce(SIGNED_IN)
    .mockResolvedValueOnce({ ...SIGNED_IN, signedInUntilMs: null, canAllowHere: true });
  bridgeMock.listT3CodeProjects.mockRejectedValueOnce(new Error("Sign-in revoked"));
  bridgeMock.allowDohcInT3Code.mockResolvedValueOnce(SIGNED_IN);
  renderList();
  await chooseT3Code();
  const defaultMode = await screen.findByTestId("t3-code-allow-mode-auto-accept-edits");
  expect(defaultMode.getAttribute("aria-checked")).toBe("true");
  await userEvent.click(await screen.findByTestId("t3-code-allow-mode-approval-required"));
  await userEvent.click(screen.getByTestId("t3-code-allow-start"));
  expect(await screen.findAllByTestId("t3-code-thread")).toHaveLength(2);
  expect(bridgeMock.listT3CodeProjects).toHaveBeenCalledTimes(2);
});

it("reuses a created thread after an introduction fails and the agent is renamed", async () => {
  bridgeMock.readT3CodeConnection.mockResolvedValue(SIGNED_IN);
  bridgeMock.readyAgentThread.mockRejectedValueOnce(new Error("Thread busy"));
  const list = renderList();
  await chooseT3Code();
  await userEvent.click(await screen.findByTestId("t3-code-new-thread"));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  await screen.findByTestId("agent-add-error");
  await userEvent.click(screen.getByTestId("agent-add-back"));
  await userEvent.clear(nameField());
  await userEvent.type(nameField(), "Editor");
  await userEvent.click(screen.getByTestId("agent-add-next"));
  await userEvent.click(await screen.findByTestId("t3-code-new-thread"));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  expect(bridgeMock.startT3CodeThread).toHaveBeenCalledOnce();
  expect(bridgeMock.readyAgentThread).toHaveBeenLastCalledWith({
    workspaceId: "ws-1",
    agentId: "t3-code",
    name: "Editor",
    threadId: "t-new",
  });
  expect(list.onSave).toHaveBeenCalledOnce();
});

it("checks the introduction again under a new T3 Code permission after a failed save", async () => {
  bridgeMock.readT3CodeConnection.mockResolvedValue(allowedHere("auto"));
  bridgeMock.allowDohcInT3Code.mockResolvedValueOnce(allowedHere("approval-required"));
  const list = renderList();
  list.onSave.mockResolvedValueOnce(null);
  await chooseT3Code();
  await userEvent.click(await screen.findByTestId("t3-code-new-thread"));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  await screen.findByTestId("agent-add-error");
  await userEvent.click(screen.getByTestId("t3-code-allow-again-start"));
  await userEvent.click(screen.getByTestId("t3-code-allow-mode-approval-required"));
  await userEvent.click(screen.getByTestId("t3-code-allow-start"));
  await userEvent.click(await screen.findByTestId("t3-code-new-thread"));
  bridgeMock.readyAgentThread.mockRejectedValueOnce(new Error("Permission denied"));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  expect(bridgeMock.startT3CodeThread).toHaveBeenCalledOnce();
  expect(bridgeMock.readyAgentThread).toHaveBeenCalledTimes(2);
  expect(list.onSave).toHaveBeenCalledOnce();
});

it("fits a unique name into the limit for a second thread with the same long title", async () => {
  const title = "A".repeat(80);
  bridgeMock.readT3CodeConnection.mockResolvedValue(SIGNED_IN);
  bridgeMock.listT3CodeThreads.mockResolvedValueOnce(onePage(thread("second", title)));
  const list = renderList(withChief({ name: title }));
  await chooseT3Code();
  await userEvent.click(await screen.findByTestId("t3-code-thread"));
  await userEvent.click(screen.getByTestId("agent-add-confirm"));
  expect(list.onSave.mock.calls[0]?.[0].agents["t3-code-2"]?.name).toBe("A".repeat(78) + " 2");
});
