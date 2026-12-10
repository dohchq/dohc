// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentThreadLine, AgentThreadLinesEvent } from "../../ipc/bridgeContract";
import {
  DEFAULT_USER_SETTINGS,
  type AgentSettings,
  type DesktopUserSettings,
} from "../../settings/userSettings";
import { deferred } from "../../testing/deferred";
import type { ReportShellFailure } from "../shell/useShellError";
import { AgentThreadLines, AgentThreadLinesProvider } from "./AgentThreadLines";

const NOW = Date.UTC(2026, 10, 14, 9, 0, 0);

const agent = (name: string, more: Partial<AgentSettings> = {}): AgentSettings => ({
  name,
  hue: "olive",
  thread: { tool: "t3-code", id: `t3-${name}` },
  workspaces: ["ws-a"],
  changesFiles: true,
  enabled: true,
  timeoutMinutes: 30,
  ...more,
});
const settingsWith = (agents: DesktopUserSettings["agents"]): DesktopUserSettings => ({
  ...DEFAULT_USER_SETTINGS,
  agents,
});
const NOVA = settingsWith({ nova: agent("Nova") });

const line = (more: Partial<AgentThreadLine> = {}): AgentThreadLine => ({
  agentId: "nova",
  chatThreadId: "thread-1",
  forwardedAtMs: 0,
  questionId: null,
  threadWaiting: false,
  state: "working",
  sinceMs: NOW - 4_000,
  ...more,
});

function stubDesktop() {
  const listeners = new Set<(event: AgentThreadLinesEvent) => void>();
  const reads: Array<{
    workspaceId: string;
    answer: ReturnType<typeof deferred<AgentThreadLinesEvent>>;
  }> = [];
  let revision = 0;
  const desktop = {
    readAgentThreadLines: vi.fn(({ workspaceId }: { workspaceId: string }) => {
      const answer = deferred<AgentThreadLinesEvent>();
      reads.push({ workspaceId, answer });
      return answer.promise;
    }),
    onAgentThreadLines: vi.fn((listener: (event: AgentThreadLinesEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    openAgentThread: vi.fn(async (_input: { workspaceId: string; agentId: string }) => undefined),
  };
  vi.stubGlobal("dohcDesktop", desktop);
  return {
    desktop,
    listeners,
    reads,
    push: (lines: AgentThreadLine[], workspaceId = "ws-a") =>
      act(() => {
        revision += 1;
        for (const listener of [...listeners]) listener({ workspaceId, revision, lines });
      }),
  };
}

const report = vi.fn<ReportShellFailure>();
const clear = vi.fn<(identity: string) => void>();

function chat(
  props: {
    workspaceId?: string;
    shown?: string;
    settings?: DesktopUserSettings | null;
    ready?: boolean;
    chatThreadIds?: readonly (string | null)[];
  } = {},
) {
  const workspaceId = props.workspaceId ?? "ws-a";
  return (
    <AgentThreadLinesProvider
      workspaceId={workspaceId}
      ready={props.ready ?? true}
      settings={props.settings === undefined ? NOVA : props.settings}
      report={report}
      clear={clear}
    >
      <AgentThreadLines
        workspaceId={props.shown ?? workspaceId}
        chatThreadIds={props.chatThreadIds ?? ["thread-1"]}
      />
    </AgentThreadLinesProvider>
  );
}

afterEach(() => {
  cleanup();
  report.mockReset();
  clear.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "visibilityState");
});

it("shows a line for the chat thread on screen, and none for another chat thread", () => {
  const { push } = stubDesktop();
  render(chat());
  expect(screen.queryByTestId("agent-thread-lines")).toBeNull();

  push([line({ chatThreadId: "thread-2" })]);
  expect(screen.queryByTestId("agent-thread-line")).toBeNull();

  push([line({ chatThreadId: "thread-2" }), line({ state: "in-line" })]);
  const shown = screen.getByTestId("agent-thread-line");
  expect(shown.dataset.state).toBe("in-line");
  expect(within(shown).getByRole("status").textContent).toContain("Nova");

  // The agent replied here: its line goes.
  push([line({ chatThreadId: "thread-2" })]);
  expect(screen.queryByTestId("agent-thread-line")).toBeNull();
});

it("offers Answer here only while the thread waits on a question", () => {
  const { push } = stubDesktop();
  render(chat());
  const buttons = () => screen.getAllByRole("button").map((button) => button.textContent);

  // An approval, say, is answered in the tool.
  push([line({ state: "waiting-in-tool", threadWaiting: true })]);
  expect(buttons()).toEqual(["Open in T3 Code"]);

  push([line({ state: "waiting-in-tool", threadWaiting: true, questionId: "question-1" })]);
  expect(buttons()).toEqual(["Answer here", "Open in T3 Code"]);
  expect(within(screen.getByRole("status")).getByText("Waiting for you in T3 Code")).toBeTruthy();

  push([line({ state: "working" })]);
  expect(buttons()).toEqual(["Open in T3 Code"]);
});

it("shows nothing for another workspace's lines", async () => {
  const { push, reads } = stubDesktop();
  const view = render(chat());
  push([line()], "ws-b");
  expect(screen.queryByTestId("agent-thread-line")).toBeNull();

  push([line()]);
  expect(screen.getByTestId("agent-thread-line")).toBeTruthy();
  view.rerender(chat({ shown: "ws-b" }));
  expect(screen.queryByTestId("agent-thread-line")).toBeNull();

  const moved = settingsWith({ nova: agent("Nova", { workspaces: ["ws-a", "ws-b"] }) });
  view.rerender(chat({ workspaceId: "ws-b", settings: moved }));
  expect(reads.map((read) => read.workspaceId)).toEqual(["ws-a", "ws-b"]);
  await act(async () => {
    reads[0]!.answer.resolve({ workspaceId: "ws-a", revision: 90, lines: [line()] });
    await Promise.resolve();
  });
  expect(screen.queryByTestId("agent-thread-line")).toBeNull();
  await act(async () => {
    reads[1]!.answer.resolve({
      workspaceId: "ws-b",
      revision: 91,
      lines: [line({ state: "silent" })],
    });
    await Promise.resolve();
  });
  expect(screen.getByTestId("agent-thread-line").dataset.state).toBe("silent");
});

it("opens the agent's thread, and reports a refusal with Try again", async () => {
  const { desktop, push } = stubDesktop();
  render(chat());
  push([line({ state: "waiting-in-tool" })]);
  const failure = new Error("T3 Code is not running. Open it, then try again.");
  desktop.openAgentThread.mockRejectedValueOnce(failure);
  fireEvent.click(screen.getByRole("button", { name: "Open in T3 Code" }));
  expect(desktop.openAgentThread).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "ws-a",
    agentId: "nova",
  });
  await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
  const reported = report.mock.calls[0]![0];
  expect(reported.message).toBe(
    "dohc could not open Nova's thread in T3 Code. T3 Code is not running. Open it, then try again.",
  );
  expect(reported.cause).toBe(failure);
  expect(clear).not.toHaveBeenCalled();

  await act(async () => reported.retry?.());
  expect(desktop.openAgentThread).toHaveBeenCalledTimes(2);
  expect(clear).toHaveBeenCalledExactlyOnceWith(reported.identity);
  expect(report).toHaveBeenCalledOnce();
});
