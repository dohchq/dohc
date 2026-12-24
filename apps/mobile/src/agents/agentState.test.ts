import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PhoneAgentRun } from "@dohc/workspace-contracts/chat-wakes";
import type { AgentRunResult } from "@dohc/workspace-contracts/relay";
import { noticeRecord, type NoticeRecord } from "../server/notices";
import { NO_QUESTIONS, type OpenQuestionList } from "../server/openQuestions";
import type { OutboxState } from "../server/outbox";
import {
  agentState,
  createAgentStates,
  ENDED_SHOWN_MS,
  spokenState,
  type AgentStates,
} from "./agentState";

const NOW = 1_000_000_000;
const finished: AgentRunResult = { outcome: "finished", askedBy: "owner" };

const run = (
  runId: string,
  threadId = "t-1",
  agentName = "Nova",
  agentId = agentName.toLowerCase(),
): PhoneAgentRun => ({
  runId,
  threadId,
  messageId: "m-1",
  agentId,
  agentName,
  leaseMs: 30_000,
});

const ended = (
  runId: string,
  createdAtMs: number,
  runResult: unknown = finished,
  { thread = "t-1", ...fields }: Partial<NoticeRecord> & { thread?: string } = {},
): NoticeRecord =>
  noticeRecord({
    noticeId: `agent-run:w1:${runId}`,
    changeSeq: 1,
    workspaceId: "w1",
    recipientShareId: null,
    kind: "agent-run",
    senderKind: "agent",
    senderLabel: "Ana",
    title: "Nova replied",
    body: "",
    target: { thread, run: runId },
    createdAtMs,
    readAtMs: null,
    dismissedAtMs: null,
    expiresAtMs: NOW * 2,
    runResult,
    ...fields,
  })!;

const question = (messageId: string, threadId = "t-1", workspaceId = "w1") => ({
  workspaceId,
  threadId,
  messageId,
  askedAtMs: 1,
});

/** The parts the store reads, each changed by hand. */
function world() {
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  const publish = () => {
    for (const listener of [...listeners]) listener();
  };
  let runs: readonly PhoneAgentRun[] = [];
  let heard: readonly PhoneAgentRun[] = [];
  let known = true;
  let list: OpenQuestionList = { ...NO_QUESTIONS, confirmed: true, asOf: 1 };
  let rows: readonly NoticeRecord[] = [];
  let current = true;
  let answers: OutboxState["records"] = [];
  let reads = 1;
  const states: AgentStates = createAgentStates({
    workspaceId: "w1",
    scope: { origin: "https://dohc.test", accountId: "ana" },
    wakes: {
      wantRuns: () => () => undefined,
      runs: () => runs,
      runsHeard: () => heard,
      runsKnown: () => known,
      subscribe,
    },
    questions: { state: () => list, subscribe, want: () => () => undefined, reread: () => ++reads },
    notices: {
      state: () => ({
        notices: rows.filter((row) => row.dismissedAtMs === null),
        agentRuns: [...rows].sort((a, b) => b.createdAtMs - a.createdAtMs),
        confirmed: current,
        current,
        reads: { problem: null, failures: 0 },
        marks: { problem: null, failures: 0 },
      }),
      subscribe,
    },
    outbox: {
      state: () => ({ status: "ready", records: answers }) as unknown as OutboxState,
      subscribe,
    },
  });
  const changes = vi.fn();
  states.subscribe(changes);
  const end = states.start();
  const leave = states.want();
  return {
    states,
    changes,
    leave,
    end,
    listening: () => listeners.size,
    publish,
    says(...threads: string[]) {
      const state = agentState(states.facts(), threads.length ? threads : ["t-1"]);
      return state && spokenState(state);
    },
    runs(...next: PhoneAgentRun[]) {
      runs = heard = next;
      publish();
    },
    /** Every lease ran out, with no new answer. */
    lapse() {
      runs = [];
      publish();
    },
    /** An answer named these, too late to say they still run. */
    heard(...next: PhoneAgentRun[]) {
      heard = next;
      publish();
    },
    known(next: boolean) {
      known = next;
      publish();
    },
    asks(questions: ReturnType<typeof question>[], fields: Partial<OpenQuestionList> = {}) {
      list = { ...list, asOf: reads, questions, ...fields };
      publish();
    },
    notices(...next: NoticeRecord[]) {
      rows = next;
      publish();
    },
    current(next: boolean) {
      current = next;
      publish();
    },
    /** This phone's answer to `messageId`, at a stage of the outbox, or none. */
    answer(messageId: string, stage: string | null) {
      answers =
        stage === null
          ? []
          : ([
              {
                origin: "https://dohc.test",
                accountId: "ana",
                workspaceId: "w1",
                operationId: "op-1",
                messageId: "m-answer",
                sequence: 1,
                dependsOn: null,
                target: { kind: "thread", id: "t-1" },
                write: {
                  operation: "reply",
                  args: { threadId: "t-1", body: "Yes", resolves: { messageId } },
                },
                stage,
                attempted: true,
                withheld: false,
                pendingSinceMs: null,
                result: null,
              },
            ] as unknown as OutboxState["records"]);
      publish();
    },
  };
}

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

it("says working, then that it needs you, then how the last run ended, of the chat's own threads only", () => {
  const w = world();
  w.notices(ended("r-0", NOW - 10));
  w.asks([question("q-1", "t-2")]);
  w.runs(run("r-1", "t-3"));
  expect(w.says("t-1", "t-2", "t-3")).toBe("Nova is working");
  expect(w.says("t-1", "t-2")).toBe("Needs you");
  expect(w.says("t-1")).toBe("Replied");
  expect(w.says("t-9")).toBeNull();
  w.runs(run("r-1", "t-3"), run("r-2", "t-2"));
  expect(w.says("t-2", "t-3")).toBe("Nova is working");
  w.runs(run("r-1", "t-3"), run("r-2", "t-2", "Ada"));
  expect(w.says("t-2", "t-3")).toBe("2 agents working");
});

it("never shows an older run's end for a newer run that went without one", () => {
  const w = world();
  w.notices(ended("r-1", NOW - 10), ended("r-0", NOW - 5, finished, { thread: "t-2" }));
  expect(w.says()).toBe("Replied");
  w.runs(run("r-2"));
  // Its lease ran out: nobody said how it ended, here or in another thread of the same chat.
  w.runs();
  expect(w.says()).toBeNull();
  expect(w.says("t-1", "t-2")).toBeNull();
  expect(w.says("t-2"), "a chat without that run").toBe("Replied");
  // Another screen, or the background, forgets no more than the runs.
  w.leave();
  expect(w.says()).toBeNull();
  w.states.want();
  expect(w.says()).toBeNull();
  // A late Notice of the run before it, and one of a run nobody heard of, can't say which came last.
  w.notices(ended("r-1", NOW + 1));
  expect(w.says()).toBeNull();
  w.notices(ended("r-9", NOW + 1));
  expect(w.says()).toBeNull();
  // Its own end counts again.
  w.notices(ended("r-1", NOW - 10), ended("r-2", NOW + 1, { outcome: "failed" }));
  expect(w.says("t-1", "t-2")).toBe("Didn't finish");
});

it("ends a run the moment its Notice comes, before the server's next word on runs", () => {
  const w = world();
  w.runs(run("r-1"));
  w.notices(ended("r-1", NOW, { outcome: "stopped", askedBy: "owner" }));
  expect(w.says()).toBe("Stopped");
});

it("remembers a run it could only hear of, and which one came last of two", () => {
  const w = world();
  w.notices(ended("r-0", NOW - 10));
  w.heard(run("r-1"));
  w.heard();
  expect(w.says(), "r-1 began after r-0").toBeNull();
  w.runs(run("r-2"));
  w.runs();
  w.notices(
    ended("r-2", NOW, { outcome: "failed" }),
    ended("r-1", NOW + 5),
    ended("r-0", NOW - 10),
  );
  expect(w.says(), "r-1's Notice came last, not its run").toBe("Didn't finish");
  w.notices(ended("r-3", NOW + 9), ended("r-2", NOW, { outcome: "failed" }));
  expect(w.says(), "a whole run while the phone was away").toBe("Replied");
});

it("goes by the run that was going last when agents overlap in a chat, whichever began first", () => {
  const w = world();
  const [nova, scout] = [run("r-nova"), run("r-scout", "t-2", "Scout")];
  w.runs(nova);
  w.runs(nova, scout);
  w.notices(ended("r-scout", NOW, finished, { thread: "t-2" }));
  // The server's next answer has only Nova.
  w.runs(nova);
  expect(w.says("t-1", "t-2")).toBe("Nova is working");
  // Nova's computer went to sleep: Scout's reply isn't how it ended.
  w.runs();
  expect(w.says("t-1", "t-2")).toBeNull();
  expect(w.says("t-2")).toBe("Replied");
  w.notices(
    ended("r-nova", NOW + 9, { outcome: "failed" }),
    ended("r-scout", NOW, finished, { thread: "t-2", readAtMs: NOW }),
  );
  expect(w.says("t-1", "t-2")).toBe("Didn't finish");
});

it("says only what holds for all of the runs it last heard of together", () => {
  const w = world();
  w.runs(run("run_a", "t-1"), run("run_f", "t-2", "Scout"));
  w.runs();
  w.notices(ended("run_f", NOW, finished, { thread: "t-2" }));
  expect(w.says("t-1", "t-2"), "run_a's end is unsaid").toBeNull();
  const failed = ended("run_a", NOW + 5, { outcome: "failed" });
  w.notices(failed, ended("run_f", NOW, finished, { thread: "t-2" }));
  expect(w.says("t-1", "t-2")).toBeNull();
  w.notices(ended("run_a", NOW + 5), ended("run_f", NOW, finished, { thread: "t-2" }));
  expect(w.says("t-1", "t-2")).toBe("Replied");
});

it("keeps a run nobody heard of as the last, through a late Notice of one heard before it", () => {
  const w = world();
  w.runs(run("r-a"));
  w.runs(run("r-b"));
  w.runs();
  const b = ended("r-b", NOW, { outcome: "failed" });
  expect((w.notices(b), w.says())).toBe("Didn't finish");
  expect((w.notices(ended("r-c", NOW + 1), b), w.says())).toBe("Replied");
  expect((w.notices(ended("r-a", NOW + 2), ended("r-c", NOW + 1), b), w.says())).toBe("Replied");
  // The server let r-b's Notice go: it's still over.
  w.notices(ended("r-c", NOW + 1));
  expect(w.says()).toBe("Replied");
});

it("moves no run ahead because another's Notice came, without a new answer about runs", () => {
  const w = world();
  w.runs(run("r-a"), run("r-b", "t-2", "Scout"));
  w.lapse();
  const b = ended("r-b", NOW, { outcome: "failed" }, { thread: "t-2" });
  w.notices(b);
  w.runs();
  w.notices(ended("r-a", NOW + 5), b);
  expect(w.says("t-1", "t-2"), "either may have ended last").toBeNull();
});

it("keeps a replaced run apart from an unheard one, however many runs follow and whatever the server lets go", () => {
  const w = world();
  w.runs(run("r-a"));
  w.runs(run("r-b"));
  const rows = [ended("r-a", NOW + 1), ended("r-b", NOW, { outcome: "failed" })];
  w.notices(...rows);
  expect(w.says()).toBe("Didn't finish");
  for (let n = 0; n < 600; n += 1) w.runs(run(`r-${n}`, "t-2"));
  expect(w.says()).toBe("Didn't finish");
  // An unread end from before the last run stays old once that run's own Notice is read and let go.
  const old = ended("r-old", NOW - 100);
  w.notices(old, ended("r-b", NOW, { outcome: "failed" }, { readAtMs: NOW }));
  expect(w.says()).toBeNull();
  w.notices(old);
  expect(w.says()).toBeNull();
  // The same for a newer run nobody heard of.
  const u = world();
  u.notices(ended("r-new", NOW, { outcome: "failed" }, { readAtMs: NOW }), old);
  u.notices(old);
  expect(u.says()).toBeNull();
});

it("keeps a run over while the last answer still names it, though its Notice is gone", () => {
  const w = world();
  w.runs(run("r-1"));
  w.notices(ended("r-1", NOW, finished, { readAtMs: NOW }));
  w.runs(run("r-1"), run("r-2"));
  w.notices();
  w.notices(ended("r-2", NOW + 1));
  expect(w.says()).toBe("Replied");
});

it("listens only once started, and lets go of old runs and answers", () => {
  const w = world();
  for (let n = 0; n < 1_200; n += 1) {
    w.runs(run(`r-${n}`));
    if (n % 2) w.notices(ended(`r-${n}`, NOW + n));
    w.answer(`q-${n}`, "saved");
    w.answer(`q-${n}`, null);
    w.asks([]);
  }
  w.runs();
  w.notices();
  expect(w.states.remembered()).toMatchObject({ answered: 0 });
  const { heard, over } = w.states.remembered();
  expect(heard).toBeLessThanOrEqual(501);
  expect(over).toBeLessThanOrEqual(heard);
  w.leave();
  expect(w.listening(), "only its outbox").toBe(1);
  w.end();
  expect(w.listening()).toBe(0);
});

it("never sets an ended run working again, whatever becomes of its Notice", () => {
  const w = world();
  w.runs(run("r-1"));
  w.notices(ended("r-1", NOW));
  expect(w.says()).toBe("Replied");
  w.current(false);
  expect(w.says(), "a failed read").toBeNull();
  w.current(true);
  w.notices(ended("r-1", NOW), ended("r-2", NOW + 1, { outcome: "failed" }));
  expect(w.says(), "a newer Notice in its thread").toBe("Didn't finish");
  // Both ended before the answer about runs caught up, and nothing is hidden for good.
  w.runs();
  expect(w.says()).toBe("Didn't finish");
});

it("tells two agents with one name apart, and counts one agent on two computers once", () => {
  const w = world();
  w.runs(run("r-1", "t-1", "Nova", "nova"), run("r-2", "t-2", "Nova", "nova-2"));
  expect(w.says("t-1", "t-2")).toBe("2 agents working");
  expect(agentState(w.states.facts(), ["t-2"])).toMatchObject({ agentId: "nova-2" });
  w.runs(run("r-1", "t-1"), run("r-2", "t-2"));
  expect(w.says("t-1", "t-2")).toBe("Nova is working");
});

it("knows of an answer sent before any list named its question, and with no screen asking", () => {
  const w = world();
  w.leave();
  w.answer("q-1", "queued");
  w.answer("q-1", "saved");
  w.answer("q-1", null);
  w.states.want();
  // A read already on its way when the answer was saved.
  w.asks([question("q-1")], { asOf: 1 });
  expect(w.says()).toBeNull();
  w.asks([question("q-1")]);
  expect(w.says(), "a list from after it").toBe("Needs you");
});

it("keeps to the newest run when its Notice is read, dismissed, old, or says nothing", () => {
  const w = world();
  const older = ended("r-1", NOW - 100);
  for (const fields of [{ readAtMs: NOW }, { dismissedAtMs: NOW }]) {
    w.notices(older, ended("r-2", NOW, { outcome: "failed" }, fields));
    expect(w.says(), JSON.stringify(fields)).toBeNull();
  }
  w.notices(older, ended("r-2", NOW, null));
  expect(w.says(), "an older desktop's").toBeNull();
  w.notices(older, ended("r-2", NOW, { outcome: "ascended" }));
  expect(w.says(), "a newer one's").toBeNull();
  w.notices(ended("r-2", NOW, finished, { workspaceId: "w2" }));
  expect(w.says(), "another workspace's").toBeNull();
});

it("says an end only from Notices the server confirmed, once it has said what runs, and for a day", async () => {
  const w = world();
  w.known(false);
  w.notices(ended("r-1", NOW));
  expect(w.says(), "a run could be going").toBeNull();
  w.known(true);
  expect(w.says()).toBe("Replied");
  w.current(false);
  expect(w.says()).toBeNull();
  w.current(true);
  await vi.advanceTimersByTimeAsync(ENDED_SHOWN_MS - 1);
  expect(w.says()).toBe("Replied");
  await vi.advanceTimersByTimeAsync(1);
  expect(w.says(), "nothing else changed").toBeNull();
  const ahead = world();
  ahead.notices(ended("r-1", Date.now() + 2 * ENDED_SHOWN_MS));
  expect(ahead.says(), "from days ahead").toBeNull();
  const near = world();
  near.notices(ended("r-1", Date.now() + 1_000));
  expect(near.says(), "a server clock a second ahead").toBe("Replied");
});

it("takes this phone's answer off at once, until a list from after it can know", () => {
  const w = world();
  w.asks([question("q-1")]);
  expect(w.says()).toBe("Needs you");
  w.answer("q-1", "queued");
  expect(w.says()).toBeNull();
  w.asks([question("q-1")]);
  expect(w.says(), "the server hasn't it yet").toBeNull();
  w.answer("q-1", "saved");
  expect(w.says()).toBeNull();
  // Handed over to a read: the list from before it still names the question.
  w.answer("q-1", null);
  expect(w.says()).toBeNull();
  w.asks([question("q-1"), question("q-2")]);
  expect(w.says(), "asked again, or answered by nobody after all").toBe("Needs you");
  w.asks([]);
  expect(w.says()).toBeNull();
});

it("keeps asking for an answer that wasn't sent, and for another question beside an answered one", () => {
  const w = world();
  w.asks([question("q-1")]);
  w.answer("q-1", "refused");
  expect(w.says()).toBe("Needs you");
  w.answer("q-1", "queued");
  w.asks([question("q-1"), question("q-2")]);
  expect(w.says()).toBe("Needs you");
  w.asks([question("q-3", "t-1", "w2")]);
  expect(w.says(), "another workspace's").toBeNull();
  w.asks([question("q-2")], { confirmed: false });
  expect(w.says(), "a failed read's").toBeNull();
});

it("tells screens only what changes, and nothing while none wants it", () => {
  const w = world();
  w.runs(run("r-1"));
  const facts = w.states.facts();
  w.changes.mockClear();
  w.asks([]);
  w.notices(ended("r-9", NOW, finished, { workspaceId: "w2" }));
  w.publish();
  expect(w.changes).not.toHaveBeenCalled();
  expect(w.states.facts()).toBe(facts);
  w.leave();
  w.runs(run("r-2", "t-2"));
  expect(w.changes).not.toHaveBeenCalled();
});

it("says a run replied only when its computer said so", () => {
  const w = world();
  const words = Object.fromEntries(
    (
      ["finished", "no-reply", "timed-out", "failed", "not-started", "restarted", "quit"] as const
    ).map((outcome) => {
      w.notices(ended("r-1", NOW, { outcome }));
      return [outcome, w.says()];
    }),
  );
  expect(words).toEqual({
    finished: "Replied",
    "no-reply": "Didn't reply",
    "timed-out": "Didn't finish",
    failed: "Didn't finish",
    "not-started": "Didn't start",
    restarted: "Didn't finish",
    quit: "Didn't finish",
  });
});

it("keeps a run's result through the phone's saved list, and only on an agent-run Notice", () => {
  const notice = ended("r-1", NOW);
  expect(noticeRecord(JSON.parse(JSON.stringify(notice)))).toEqual(notice);
  expect(noticeRecord({ ...notice, kind: "mention" })).not.toHaveProperty("runResult");
});
