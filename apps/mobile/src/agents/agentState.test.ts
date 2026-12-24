import { expect, it } from "vitest";
import type { PhoneAgentRun } from "@dohc/workspace-contracts/chat-wakes";
import type { AgentRunResult } from "@dohc/workspace-contracts/relay";
import { noticeRecord, type NoticeRecord } from "../server/notices";
import { agentFacts, agentState, ENDED_SHOWN_MS } from "./agentState";

const NOW = 1_000_000_000;

const run = (runId: string, threadId: string, agentName = "Nova"): PhoneAgentRun => ({
  runId,
  threadId,
  messageId: "m-1",
  agentId: "nova",
  agentName,
  leaseMs: 30_000,
});

const ended = (
  threadId: string,
  createdAtMs: number,
  runResult: unknown,
  fields: Partial<NoticeRecord> = {},
): NoticeRecord =>
  noticeRecord({
    noticeId: `agent-run:w1:${threadId}-${createdAtMs}`,
    changeSeq: 1,
    workspaceId: "w1",
    recipientShareId: null,
    kind: "agent-run",
    senderKind: "agent",
    senderLabel: "Ana",
    title: "Nova replied",
    body: "",
    target: { thread: threadId, run: "r-1" },
    createdAtMs,
    readAtMs: null,
    dismissedAtMs: null,
    expiresAtMs: NOW * 2,
    ...(runResult === undefined ? {} : { runResult }),
    ...fields,
  })!;

const question = (threadId: string, workspaceId = "w1") => ({
  workspaceId,
  threadId,
  messageId: "q-1",
  askedAtMs: 1,
});
const finished: AgentRunResult = { outcome: "finished", askedBy: "owner" };

const says = (
  input: {
    runs?: PhoneAgentRun[];
    questions?: ReturnType<typeof question>[];
    confirmed?: boolean;
    notices?: NoticeRecord[];
  },
  threads = ["t-1", "t-2"],
) =>
  agentState(
    agentFacts(
      "w1",
      input.runs ?? [],
      { questions: input.questions ?? [], confirmed: input.confirmed ?? true },
      input.notices ?? [],
    ),
    threads,
    NOW,
  )?.text ?? null;

it("says working, then that it needs you, then how the last run ended, of the chat's own threads only", () => {
  const notices = [ended("t-1", NOW - 10, finished)];
  const questions = [question("t-2")];
  expect(says({ runs: [run("r-2", "t-1")], questions, notices })).toBe("Nova is working");
  expect(says({ runs: [run("r-2", "t-other")], questions, notices })).toBe("Needs you");
  expect(says({ notices })).toBe("Replied");
  expect(says({ runs: [run("r-2", "t-1")], questions, notices }, ["t-9"])).toBeNull();
  expect(says({ runs: [run("a", "t-1"), run("b", "t-2")] })).toBe("Nova is working");
  expect(says({ runs: [run("a", "t-1"), run("b", "t-2", "Ada")] })).toBe("2 agents working");
});

it("never says an agent needs you from another workspace, or from a list the phone can't confirm", () => {
  expect(says({ questions: [question("t-1", "w2")] })).toBeNull();
  expect(says({ questions: [question("t-1")], confirmed: false })).toBeNull();
});

it("says a run replied only when its computer said so", () => {
  const words = Object.fromEntries(
    (
      [
        "finished",
        "no-reply",
        "timed-out",
        "failed",
        "not-started",
        "restarted",
        "quit",
        "stopped",
      ] as const
    ).map((outcome) => [outcome, says({ notices: [ended("t-1", NOW, { outcome })] })]),
  );
  expect(words).toEqual({
    finished: "Replied",
    "no-reply": "Didn't reply",
    "timed-out": "Didn't finish",
    failed: "Didn't finish",
    "not-started": "Didn't start",
    restarted: "Didn't finish",
    quit: "Didn't finish",
    stopped: "Stopped",
  });
  expect(says({ notices: [ended("t-1", NOW, undefined)] }), "an older desktop's").toBeNull();
  expect(
    says({ notices: [ended("t-1", NOW, { outcome: "ascended" })] }),
    "a newer one's",
  ).toBeNull();
});

it("goes by the newest run, and says nothing of it once it's read, old, or says nothing itself", () => {
  const older = ended("t-1", NOW - 100, finished);
  expect(says({ notices: [ended("t-2", NOW, { outcome: "stopped" }), older] })).toBe("Stopped");
  expect(says({ notices: [older, ended("t-2", NOW, undefined)] })).toBeNull();
  expect(says({ notices: [older, ended("t-1", NOW, finished, { readAtMs: NOW })] })).toBeNull();
  expect(says({ notices: [ended("t-1", NOW - ENDED_SHOWN_MS - 1, finished)] })).toBeNull();
  expect(
    says({ notices: [ended("t-1", NOW, finished, { workspaceId: "w2" })] }),
    "another workspace's",
  ).toBeNull();
});

it("keeps a run's result through the phone's saved list, and only on an agent-run Notice", () => {
  const notice = ended("t-1", NOW, finished);
  expect(noticeRecord(JSON.parse(JSON.stringify(notice)))).toEqual(notice);
  expect(noticeRecord({ ...notice, kind: "mention", runResult: finished })).not.toHaveProperty(
    "runResult",
  );
});
