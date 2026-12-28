// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  agentThreadOperations,
  type AgentThreadAnswers,
  type AgentThreadLine,
  type AgentThreadLinesEvent,
  type AgentThreadQuestion,
  type AgentThreadQuestionBox,
} from "../../ipc/contracts/agentThreads";
import {
  DEFAULT_USER_SETTINGS,
  type AgentSettings,
  type DesktopUserSettings,
} from "../../settings/userSettings";
import { deferred } from "../../testing/deferred";
import type { ReportShellFailure } from "../shell/useShellError";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { AgentThreadLines, AgentThreadLinesProvider } from "./AgentThreadLines";

const nova: AgentSettings = {
  name: "Nova",
  hue: "olive",
  thread: { tool: "t3-code", id: "t3-nova" },
  workspaces: ["ws-a"],
  changesFiles: true,
  enabled: true,
  timeoutMinutes: 30,
};
const settings: DesktopUserSettings = { ...DEFAULT_USER_SETTINGS, agents: { nova } };

const line: AgentThreadLine = {
  agentId: "nova",
  chatThreadId: "thread-1",
  forwardedAtMs: 0,
  questionId: "q-1",
  threadWaiting: true,
  state: "waiting-in-tool",
  sinceMs: 0,
};

const question = (more: Partial<AgentThreadQuestion> = {}): AgentThreadQuestion => ({
  id: "branch",
  header: "",
  question: "Which branch should I use?",
  options: [
    { label: "Rebase", description: "Replay your commits on main", value: "rebase-value" },
    { label: "Merge", description: "", value: "merge-value" },
  ],
  multiSelect: false,
  allowCustomAnswer: false,
  required: true,
  ...more,
});
const openBox = (...questions: AgentThreadQuestion[]): AgentThreadQuestionBox => ({
  status: "open",
  requestId: "q-1",
  questions,
});

type Target = { workspaceId: string; agentId: string; requestId: string };
type Sent = { status: "answered" | "already-answered" | "closed" };

function stubDesktop() {
  const listeners = new Set<(event: AgentThreadLinesEvent) => void>();
  const reads: Array<{
    input: Target;
    answer: ReturnType<typeof deferred<AgentThreadQuestionBox>>;
  }> = [];
  const sends: Array<{
    input: Target & { answers: AgentThreadAnswers };
    answer: ReturnType<typeof deferred<Sent>>;
  }> = [];
  let revision = 0;
  const desktop = {
    // The lines come by push alone here.
    readAgentThreadLines: vi.fn(() => new Promise<AgentThreadLinesEvent>(() => undefined)),
    onAgentThreadLines: vi.fn((listener: (event: AgentThreadLinesEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    openAgentThread: vi.fn(async (_input: { workspaceId: string; agentId: string }) => undefined),
    readAgentThreadQuestion: vi.fn((input: Target) => {
      const answer = deferred<AgentThreadQuestionBox>();
      reads.push({ input, answer });
      return answer.promise;
    }),
    answerAgentThreadQuestion: vi.fn((input: Target & { answers: AgentThreadAnswers }) => {
      const answer = deferred<Sent>();
      sends.push({ input, answer });
      return answer.promise;
    }),
  };
  vi.stubGlobal("dohcDesktop", desktop);
  return {
    reads,
    sends,
    push: (lines: AgentThreadLine[]) =>
      act(() => {
        revision += 1;
        for (const listener of [...listeners]) listener({ workspaceId: "ws-a", revision, lines });
      }),
  };
}

const report = vi.fn<ReportShellFailure>();

function chat() {
  return (
    <AgentThreadLinesProvider
      workspaceId="ws-a"
      ready
      settings={settings}
      report={report}
      clear={vi.fn()}
    >
      <WorkspaceSessionProvider workspaceId="ws-a">
        <AgentThreadLines workspaceId="ws-a" chatThreadIds={["thread-1"]} />
      </WorkspaceSessionProvider>
    </AgentThreadLinesProvider>
  );
}

// Settles a read or a send, and lets the dialog take the answer.
const settle = (run: () => void) =>
  act(async () => {
    run();
    await Promise.resolve();
    await Promise.resolve();
  });

/** A chat whose line waits on a question, with Answer here pressed and the question box read. */
async function answering(...questions: AgentThreadQuestion[]) {
  const stub = stubDesktop();
  render(chat());
  stub.push([line]);
  fireEvent.click(screen.getByRole("button", { name: "Answer here" }));
  await settle(() => stub.reads[0]!.answer.resolve(openBox(...questions)));
  return stub;
}

const dialog = () => screen.getByRole("dialog", { name: "Answer Nova" });
const send = () => fireEvent.click(screen.getByRole("button", { name: "Answer" }));

afterEach(() => {
  cleanup();
  report.mockReset();
  vi.unstubAllGlobals();
});

it("can send a full text field and every option plus a full custom entry through IPC", async () => {
  const options = Array.from({ length: 50 }, (_, i) => ({
    label: String(i),
    description: "",
    value: String(i).padStart(2_000, "x"),
  }));
  const { sends } = await answering(
    question({ id: "why", options: [] }),
    question({ id: "checks", options, multiSelect: true, allowCustomAnswer: true }),
  );
  const [text, entry] = screen.getAllByRole<HTMLInputElement>("textbox");
  expect(text!.maxLength).toBe(20_000);
  expect(entry!.maxLength).toBe(2_000);
  const answer = "a".repeat(text!.maxLength);
  const custom = "b".repeat(entry!.maxLength);
  fireEvent.change(text!, { target: { value: answer } });
  for (const box of screen.getAllByRole("checkbox", { name: /^\d+$/ })) fireEvent.click(box);
  fireEvent.change(entry!, { target: { value: custom } });
  send();
  const { payload } = agentThreadOperations.answerAgentThreadQuestion;
  expect(payload.parse(sends[0]!.input).answers).toEqual({
    why: answer,
    checks: [...options.map((option) => option.value), custom],
  });
});

it("sends the values of every option ticked, in the question's order, with the person's own text last", async () => {
  const { sends } = await answering(
    question({
      id: "checks",
      question: "Which checks should run?",
      multiSelect: true,
      allowCustomAnswer: true,
      options: [
        { label: "Lint", description: "", value: "lint" },
        { label: "Types", description: "", value: "types" },
        { label: "Tests", description: "", value: "tests" },
      ],
    }),
  );
  fireEvent.click(screen.getByRole("checkbox", { name: "Tests" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Lint" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Types" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Types" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Your own answer" }), {
    target: { value: "  the desktop e2e  " },
  });
  // Typing an own answer ticks it.
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Your own answer" }).checked).toBe(
    true,
  );
  send();
  expect(sends[0]!.input.answers).toEqual({ checks: ["lint", "tests", "the desktop e2e"] });

  // Unticked, the own answer stays typed and is left out.
  await settle(() => sends[0]!.answer.reject(new Error("T3 Code is not running.")));
  fireEvent.click(screen.getByRole("checkbox", { name: "Your own answer" }));
  send();
  expect(sends[1]!.input.answers).toEqual({ checks: ["lint", "tests"] });
});

it("keeps the form and what was typed when the send is refused, and can send again", async () => {
  const { sends } = await answering(
    question({ id: "why", question: "Why did the build fail?", options: [] }),
  );
  const field = screen.getByRole<HTMLTextAreaElement>("textbox");
  fireEvent.change(field, { target: { value: "A stale lockfile." } });
  send();
  await settle(() => sends[0]!.answer.reject(new Error("Answer each question before sending.")));

  expect(within(dialog()).getByRole("alert").textContent).toBe(
    "dohc could not send your answer. Answer each question before sending.",
  );
  expect(field.value).toBe("A stale lockfile.");
  expect(report).not.toHaveBeenCalled();
  const again = screen.getByRole<HTMLButtonElement>("button", { name: "Answer" });
  expect(again.disabled).toBe(false);
  expect(document.activeElement).toBe(again);
  // The words sit over the buttons.
  expect(
    within(dialog()).getByRole("alert").compareDocumentPosition(again) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();

  fireEvent.click(again);
  expect(within(dialog()).queryByRole("alert")).toBeNull();
  expect(sends[1]!.input.answers).toEqual({ why: "A stale lockfile." });
  await settle(() => sends[1]!.answer.resolve({ status: "answered" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});
