import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PhoneAgentRun } from "@dohc/workspace-contracts/chat-wakes";
import type { AgentRunResult } from "@dohc/workspace-contracts/relay";
import { noticeRecord, type NoticeRecord } from "../server/notices";
import { NO_QUESTIONS, type OpenQuestionList } from "../server/openQuestions";
import type { OutboxState } from "../server/outbox";
import {
  agentState,
  createAgentStates,
  spokenState,
  type AgentStates,
  DONE_MS,
  HANDOFF_MS,
} from "./agentState";

const NOW = 1_000_000_000;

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

const ended = (runId: string, fields: Partial<NoticeRecord> = {}): NoticeRecord =>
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
    target: { thread: "t-1", run: runId },
    createdAtMs: NOW,
    readAtMs: null,
    dismissedAtMs: null,
    expiresAtMs: NOW * 2,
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
  let list: OpenQuestionList = { ...NO_QUESTIONS, confirmed: true, asOf: 1 };
  let rows: readonly NoticeRecord[] = [];
  let answers: OutboxState["records"] = [];
  let reads = 1;
  const recheckRuns = vi.fn();
  const wantQuestions = vi.fn(() => () => undefined);
  const create = (): AgentStates =>
    createAgentStates({
      workspaceId: "w1",
      scope: { origin: "https://dohc.test", accountId: "ana" },
      wakes: {
        wantRuns: () => () => undefined,
        runs: () => runs,
        recheckRuns,
        subscribe,
      },
      questions: {
        state: () => list,
        subscribe,
        want: wantQuestions,
        reread: () => ++reads,
      },
      notices: {
        state: () => ({
          notices: rows.filter((row) => row.dismissedAtMs === null),
          agentRuns: [...rows].sort((a, b) => b.createdAtMs - a.createdAtMs),
          confirmed: true,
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
  const states = create();
  const changes = vi.fn();
  const finishes = vi.fn();
  states.subscribe(changes);
  // As a screen with each of these chats on it plays them.
  let screen: string[][] = [["t-1"]];
  states.subscribe(() => {
    for (const threads of screen) {
      const finish = agentState(states.facts(), threads)?.finish;
      if (finish !== undefined && states.claim(finish)) finishes();
    }
  });
  const end = states.start();
  let unwant = states.want();
  /** The one screen goes, and none takes over. */
  const leave = () => {
    unwant();
    vi.advanceTimersByTime(HANDOFF_MS);
  };
  return {
    states,
    changes,
    finishes,
    wantQuestions,
    recheckRuns,
    shows: (...chats: string[][]) => void (screen = chats),
    leave,
    /** One screen goes as another comes, as React runs them: every cleanup, then every effect. */
    handOver(next = states.want) {
      unwant();
      unwant = next();
    },
    end,
    listening: () => listeners.size,
    publish,
    says(...threads: string[]) {
      const state = agentState(states.facts(), threads.length ? threads : ["t-1"]);
      return state && spokenState(state);
    },
    runs(...next: PhoneAgentRun[]) {
      runs = next;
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
    /** This phone's one answer to `messageId`, at a stage of the outbox, or none. */
    answer(messageId: string, stage: string | null) {
      this.answers(...(stage === null ? [] : [[messageId, stage] as const]));
    },
    /** All the answers the outbox holds, oldest first. */
    answers(...held: (readonly [messageId: string, stage: string, fields?: object])[]) {
      answers = held.map(([messageId, stage, fields], index) => ({
        origin: "https://dohc.test",
        accountId: "ana",
        workspaceId: "w1",
        operationId: `op-${index}`,
        messageId: `m-answer-${index}`,
        sequence: index + 1,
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
        ...fields,
      })) as unknown as OutboxState["records"];
      publish();
    },
    /** Another store over the same parts, wanted before it starts, as a screen wants it first. */
    again() {
      const next = create();
      next.want();
      return {
        start: () => void next.start(),
        says(...threads: string[]) {
          const state = agentState(next.facts(), threads.length ? threads : ["t-1"]);
          return state && spokenState(state);
        },
      };
    },
  };
}

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

it("says working, then that it needs you, of the chat's own threads only", () => {
  const w = world();
  w.asks([question("q-1", "t-2")]);
  w.runs(run("r-1", "t-3"));
  expect(w.says("t-1", "t-2", "t-3")).toBe("Nova is working");
  expect(w.says("t-1", "t-2")).toBe("Needs you");
  expect(w.says("t-1")).toBeNull();
  w.runs(run("r-1", "t-3"), run("r-2", "t-2"));
  expect(w.says("t-2", "t-3")).toBe("Nova is working");
  w.runs(run("r-1", "t-3"), run("r-2", "t-2", "Ada"));
  expect(w.says("t-2", "t-3")).toBe("2 agents working");
  w.runs();
  expect(w.says("t-3"), "a run that went says nothing of how").toBeNull();
});

it("stops a run the moment its Notice comes, whatever becomes of the Notice, and no other", () => {
  const w = world();
  w.runs(run("r-1"), run("r-2", "t-2", "Ada"));
  w.notices(ended("r-1"));
  expect(w.says("t-1", "t-2")).toBe("Ada is working");
  w.notices(ended("r-1", { dismissedAtMs: NOW, readAtMs: NOW }));
  expect(w.says()).toBeNull();
  // Asked again, a new run works beside the old one's Notice.
  w.runs(run("r-3"));
  expect(w.says()).toBe("Nova is working");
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
  w.asks([question("q-1")], { asOf: 2 });
  expect(w.says()).toBeNull();
  w.asks([question("q-1")]);
  expect(w.says(), "a list from after it").toBe("Needs you");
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
  w.notices(ended("r-9", { workspaceId: "w2" }));
  w.publish();
  expect(w.changes).not.toHaveBeenCalled();
  expect(w.states.facts()).toBe(facts);
  w.leave();
  w.runs(run("r-2", "t-2"));
  expect(w.changes).not.toHaveBeenCalled();
});

it("listens only once started, and forgets an answer once a list knows of it", () => {
  const w = world();
  w.answer("q-1", "saved");
  w.answer("q-1", null);
  w.asks([]);
  // Asked again under the same ID, as after another answer to it was undone.
  w.asks([question("q-1")], { asOf: 2 });
  expect(w.says()).toBe("Needs you");
  w.leave();
  expect(w.listening(), "only its outbox").toBe(1);
  w.end();
  expect(w.listening()).toBe(0);
});

it("trusts no list from before it started, as one kept through a workspace switch", () => {
  const w = world();
  w.asks([question("q-1")]);
  expect(w.says()).toBe("Needs you");
  // Answered, saved and handed over, then this store is made again over the same list.
  w.end();
  const again = w.again();
  expect(again.says()).toBeNull();
  again.start();
  expect(again.says(), "the list is still the old one").toBeNull();
  w.asks([question("q-2", "t-2")]);
  expect(again.says("t-2")).toBe("Needs you");
});

it("counts an answer that went through after one that failed", () => {
  const w = world();
  w.asks([question("q-1")]);
  w.answers(["q-1", "refused"]);
  expect(w.says()).toBe("Needs you");
  w.answers(["q-1", "refused"], ["q-1", "queued"]);
  expect(w.says()).toBeNull();
  w.answers(["q-1", "refused"], ["q-1", "saved"]);
  expect(w.says()).toBeNull();
  w.answers(["q-1", "refused"]);
  expect(w.says(), "until a list from after it").toBeNull();
  w.asks([]);
  expect(w.says()).toBeNull();
});

it("stays quiet through a lost connection for any answer that may have gone, or goes by itself", () => {
  const w = world();
  w.asks([question("q-1")]);
  const quiet = [
    ["queued", { attempted: false }],
    ["queued", { attempted: false, held: "offline" }],
    ["sending", {}],
    // The server saved it, and its answer was lost.
    ["sending", { held: "offline" }],
    ["stalled", { held: "busy" }],
    ["sending", { withheld: true }],
  ] as const;
  for (const [stage, fields] of quiet) {
    w.answers(["q-1", stage, fields]);
    // A list read meanwhile may be from before the server had it.
    w.asks([question("q-1")]);
    expect(w.says(), `${stage} ${JSON.stringify(fields)}`).toBeNull();
  }
  // Never tried, and waiting for the person to send it.
  const waiting = world();
  waiting.asks([question("q-1")]);
  waiting.answers(["q-1", "queued", { attempted: false, withheld: true }]);
  expect(waiting.says()).toBe("Needs you");
});

const mine: AgentRunResult = { outcome: "finished", askedBy: "owner" };

it("gives a job this person watched finish its one moment, then nothing", async () => {
  const w = world();
  w.runs(run("r-1"));
  // Nothing is published while it goes on, however long.
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  w.runs();
  expect(w.finishes).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(4_000);
  w.notices(ended("r-1", { runResult: mine }));
  expect(w.finishes).toHaveBeenCalledTimes(1);
  expect(w.says()).toBe("Nova is done");
  w.publish();
  await vi.advanceTimersByTimeAsync(DONE_MS - 1);
  expect(w.says()).toBe("Nova is done");
  await vi.advanceTimersByTimeAsync(1);
  expect(w.says()).toBeNull();
  // Read again, as after a refresh, or run through the server's last answer once more.
  w.notices(ended("r-1", { runResult: mine, readAtMs: NOW }));
  w.runs(run("r-1"));
  w.runs();
  expect(w.finishes).toHaveBeenCalledTimes(1);
});

it("has it when the Notice comes before the server's next word on runs", () => {
  const w = world();
  w.runs(run("r-1"), run("r-2", "t-2", "Ada"));
  w.notices(ended("r-1", { runResult: mine }));
  expect(w.finishes).toHaveBeenCalledTimes(1);
  expect(w.says("t-1", "t-2"), "another still works in the chat").toBe("Ada is working");
  expect(w.says("t-1")).toBe("Nova is done");
});

it("has it only where the finish shows, and one for finishes heard of together", () => {
  const w = world();
  w.shows(["t-2"]);
  w.runs(run("r-1"));
  w.notices(ended("r-1", { runResult: mine }));
  expect(w.finishes, "another chat's").not.toHaveBeenCalled();
  // The chat says another agent still works, so it shows no finish.
  w.shows(["t-1", "t-2"]);
  w.runs(run("r-2"), run("r-3", "t-2", "Ada"));
  w.notices(ended("r-2", { runResult: mine }));
  expect(w.says("t-1", "t-2")).toBe("Ada is working");
  expect(w.finishes).not.toHaveBeenCalled();
  w.shows(["t-1"], ["t-2"]);
  w.runs(run("r-4"), run("r-5", "t-2", "Ada"));
  w.notices(ended("r-4", { runResult: mine }), ended("r-5", { runResult: mine }));
  expect([w.says("t-1"), w.says("t-2")]).toEqual(["Nova is done", "Ada is done"]);
  expect(w.finishes).toHaveBeenCalledTimes(1);
});

it("shows a chat's newest finish, though an older one there was never seen", () => {
  const w = world();
  w.shows(["t-1", "t-2"], ["t-3"]);
  w.runs(run("r-1"), run("r-2", "t-2", "Ada"), run("r-3", "t-3", "Kai"));
  const over = ["r-1", "r-3", "r-2"].map((runId) => ended(runId, { runResult: mine }));
  w.notices(...over.slice(0, 1));
  expect(w.finishes, "Ada still works there").not.toHaveBeenCalled();
  w.notices(...over.slice(0, 2));
  expect(w.finishes).toHaveBeenCalledTimes(1);
  w.notices(...over);
  expect(w.says("t-1", "t-2")).toBe("Ada is done");
  expect(w.finishes).toHaveBeenCalledTimes(2);
});

it("keeps a finish and what it watches from one screen to the next", () => {
  const w = world();
  w.shows();
  w.runs(run("r-1"), run("r-2", "t-2", "Ada"));
  w.notices(ended("r-1", { runResult: mine }));
  // Ada's run went, and its Notice is still to come.
  w.runs();
  w.shows(["t-1"], ["t-2"]);
  w.handOver(w.states.watch);
  expect(w.says()).toBe("Nova is done");
  w.handOver();
  w.notices(ended("r-1", { runResult: mine }), ended("r-2", { runResult: mine }));
  expect(w.says("t-2")).toBe("Ada is done");
  // The app goes in the middle of one.
  w.handOver(() => {
    w.states.pause();
    return w.states.want();
  });
  expect(w.says("t-1", "t-2")).toBeNull();
});

it("has no moment for a job that ended between two visits, however short", () => {
  const w = world();
  w.runs(run("r-1"));
  w.leave();
  // The runs outlive a visit for a moment, and the first answer of the next says this one went.
  w.states.want();
  expect(w.says()).toBe("Nova is working");
  w.runs();
  w.notices(ended("r-1", { runResult: mine }));
  expect(w.finishes).not.toHaveBeenCalled();
  expect(w.says()).toBeNull();
});

it("has no moment for a job that ends once the app is away, though no screen has heard", () => {
  const w = world();
  const [first, second] = [run("r-1"), run("r-2", "t-2")];
  w.shows(["t-1"], ["t-2"]);
  w.runs(first, second);
  w.states.pause();
  expect(w.says(), "still going").toBe("Nova is working");
  w.notices(ended("r-1", { runResult: mine }));
  // Back within a moment, with the runs held from before, one of which ended meanwhile.
  w.states.resume();
  w.publish();
  w.runs();
  w.notices(ended("r-1", { runResult: mine }), ended("r-2", { runResult: mine }));
  expect(w.finishes).not.toHaveBeenCalled();
  expect(w.says("t-1", "t-2")).toBeNull();
  // One the server names anew is watched again.
  w.runs(run("r-3"));
  w.states.pause();
  w.recheckRuns.mockClear();
  w.states.resume();
  expect(w.recheckRuns).toHaveBeenCalledTimes(1);
  w.runs(run("r-3"));
  w.notices(ended("r-3", { runResult: mine }));
  expect(w.finishes).toHaveBeenCalledTimes(1);
});

it("asks for no open questions while only a conversation watches", () => {
  const w = world();
  w.leave();
  w.wantQuestions.mockClear();
  const unwatch = w.states.watch();
  w.runs(run("r-1"));
  expect(w.says()).toBe("Nova is working");
  expect(w.wantQuestions).not.toHaveBeenCalled();
  unwatch();
  vi.advanceTimersByTime(HANDOFF_MS);
  expect(w.says()).toBeNull();
});

it("has no moment for an automation's job, one that went wrong, or one an older computer reports", () => {
  for (const runResult of [
    { outcome: "finished", askedBy: "automation" },
    { outcome: "finished" },
    { outcome: "no-reply", askedBy: "owner" },
    { outcome: "failed", askedBy: "owner" },
    { outcome: "stopped", askedBy: "owner" },
    undefined,
  ]) {
    const w = world();
    w.runs(run("r-1"));
    w.notices(ended("r-1", runResult ? { runResult: runResult as AgentRunResult } : {}));
    expect(w.finishes, JSON.stringify(runResult)).not.toHaveBeenCalled();
    expect(w.says()).toBeNull();
  }
});

it("has no moment for a job that ended unwatched, or whose Notice comes late", async () => {
  const w = world();
  w.notices(ended("r-0", { runResult: mine }));
  expect(w.finishes, "never seen going").not.toHaveBeenCalled();
  // Away, as in the background, and back to find it done.
  w.runs(run("r-1"));
  w.leave();
  w.runs();
  w.notices(ended("r-1", { runResult: mine }));
  const again = w.states.want();
  expect(w.finishes).not.toHaveBeenCalled();
  expect(w.says()).toBeNull();
  // Its computer slept, and told much later.
  w.runs(run("r-2"));
  w.runs();
  await vi.advanceTimersByTimeAsync(30_001);
  w.notices(ended("r-2", { runResult: mine }));
  expect(w.finishes).not.toHaveBeenCalled();
  // A moment on screen doesn't wait for the next visit.
  w.runs(run("r-3"));
  w.notices(ended("r-3", { runResult: mine }));
  expect(w.says()).toBe("Nova is done");
  again();
  vi.advanceTimersByTime(HANDOFF_MS);
  w.states.want();
  expect(w.says()).toBeNull();
  expect(w.finishes).toHaveBeenCalledTimes(1);
});

it("keeps a run's result through the phone's saved list, and only one it knows", () => {
  const notice = ended("r-1", { runResult: mine });
  expect(noticeRecord(JSON.parse(JSON.stringify(notice)))).toEqual(notice);
  expect(noticeRecord({ ...notice, runResult: { outcome: "ascended" } })).not.toHaveProperty(
    "runResult",
  );
  expect(noticeRecord({ ...notice, kind: "mention" })).not.toHaveProperty("runResult");
});
