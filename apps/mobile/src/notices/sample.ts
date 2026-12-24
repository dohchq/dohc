import {
  NOTICE_KINDS,
  type NoticeKind,
  type NoticeMark,
  type NoticeTarget,
} from "@dohc/workspace-contracts/relay";
import { sampleScope } from "../conversation/sample";
import type { WriteOutbox } from "../conversation/conversationWrites";
import type { NoticeRecord } from "../server/notices";
import type { OpenQuestionList, OpenQuestionStore } from "../server/openQuestions";
import { applyMark, type NoticeListState, type NoticeStore } from "../server/noticeStore";

// Sample Notices for design review only, as the relay sends them to the phone, in a store in memory that the server's
// Notices reads as it reads the account's. Their threads are the conversation sample's (src/conversation/sample.ts).

interface Seed {
  readonly id: string;
  readonly kind: NoticeKind;
  readonly from: string;
  readonly title: string;
  readonly body?: string;
  readonly target: NoticeTarget | null;
  readonly minutes: number;
  readonly read?: true;
}

const seeds: readonly Seed[] = [
  {
    id: "n1",
    kind: "mention",
    from: "Maya Chen",
    title: "Maya Chen mentioned you in #planning",
    body: "Can you check the train times for the 15th?",
    target: { thread: "t-planning" },
    minutes: 2,
  },
  {
    id: "n2",
    kind: "agent-run",
    from: "Nova",
    title: "Nova finished updating the itinerary app",
    body: "Added the Porto day trip with the 8:09 out and 19:52 back.",
    target: { thread: "thread-porto" },
    minutes: 6,
  },
  {
    id: "n3",
    kind: "automation-failed",
    from: "Budget sync",
    title: "Automation “Budget sync” failed",
    body: "The exchange-rate source didn’t answer.",
    target: null,
    minutes: 18,
  },
  {
    id: "n4",
    kind: "automation-wake",
    from: "Nova",
    title: "Your agent has work waiting",
    body: "Open dohc on a computer with your agent set up to run this step.",
    target: null,
    minutes: 60,
    read: true,
  },
  {
    id: "n5",
    kind: "share-received",
    from: "Sam Ortiz",
    title: "Sam Ortiz shared Budget with you",
    target: { path: "trip/budget.md" },
    minutes: 180,
    read: true,
  },
  // Older, read rows, so the list runs well past the screen and a drag puts rows under the bar.
  {
    id: "n6",
    kind: "agent-run",
    from: "Nova",
    title: "Nova drafted the Porto day plan",
    body: "Trains both ways, lunch near Ribeira, and the 19:52 back.",
    target: { thread: "thread-porto" },
    minutes: 300,
    read: true,
  },
  {
    id: "n7",
    kind: "chat-message",
    from: "Maya Chen",
    title: "Maya Chen replied in #planning",
    body: "The 15th works. I'll book the tram tour.",
    target: { thread: "t-planning" },
    minutes: 1440,
    read: true,
  },
  {
    id: "n8",
    kind: "chat-message",
    from: "Sam Ortiz",
    title: "Sam Ortiz commented on itinerary/days.md",
    body: "Can we move the Sintra day to the 17th?",
    target: { path: "itinerary/days.md" },
    minutes: 2880,
    read: true,
  },
  {
    id: "n9",
    kind: "agent-run",
    from: "Nova",
    title: "Nova finished updating the packing list",
    body: "Added a rain jacket and the museum passes.",
    target: { path: "trip/packing-list.md" },
    minutes: 4320,
    read: true,
  },
];

/** In notices-reply, last in the list: a mention of Sam's message in the Porto thread, so its row offers Reply. */
const replySeed: Seed = {
  id: "n10",
  kind: "mention",
  from: "Sam Ortiz",
  title: "Sam Ortiz mentioned you in #planning",
  body: "Can we leave a bit later? 8:09 is early after a late dinner.",
  target: { thread: "thread-porto", message: "r2" },
  minutes: 5760,
  read: true,
};

/** In notices-answer, first in the list: Nova's open poll and question in #planning, which their rows answer. */
const answerSeeds: readonly Seed[] = [
  {
    id: "n-answer-return",
    kind: "agent-run",
    from: "Nova",
    title: "Nova is waiting for your answer in #planning",
    body: "Which return train should the itinerary use?",
    target: { thread: "t-planning", message: "q-return" },
    minutes: 1,
  },
  {
    id: "n-answer-album",
    kind: "agent-run",
    from: "Nova",
    title: "Nova has a question in #planning",
    body: "What should I call the shared photo album?",
    target: { thread: "t-planning", message: "q-album" },
    minutes: 1,
  },
];

const seedsFor = (demo: string | null): readonly Seed[] =>
  demo === "empty"
    ? []
    : demo === "notices-reply"
      ? [...seeds, replySeed]
      : demo === "notices-answer"
        ? [...answerSeeds, ...seeds]
        : seeds;

const NONE = { problem: null, failures: 0 } as const;
const MONTH_MS = 30 * 24 * 60 * 60_000;
const nothing = () => undefined;

/**
 * The sample's Notices, newest first, each `minutes` before the store was made. A mark applies at once and is kept, as
 * the relay would keep it; nothing reads again.
 */
export function createSampleNoticeStore(demo: string | null): NoticeStore {
  const now = Date.now();
  let rows: readonly NoticeRecord[] = seedsFor(demo).map((seed) => ({
    noticeId: seed.id,
    changeSeq: 1,
    workspaceId: sampleScope.workspaceId,
    recipientShareId: null,
    kind: seed.kind,
    senderKind: NOTICE_KINDS[seed.kind].senderKind,
    senderLabel: seed.from,
    title: seed.title,
    body: seed.body ?? "",
    target: seed.target,
    createdAtMs: now - seed.minutes * 60_000,
    readAtMs: seed.read ? now : null,
    dismissedAtMs: null,
    expiresAtMs: now + MONTH_MS,
  }));
  const shown = (): NoticeListState => ({
    notices: rows.filter((row) => row.dismissedAtMs === null),
    agentRuns: rows.filter((row) => row.kind === "agent-run"),
    current: true,
    confirmed: true,
    reads: NONE,
    marks: NONE,
  });
  let state = shown();
  const listeners = new Set<() => void>();
  const apply = (mark: NoticeMark, noticeId: string | null) => {
    const at = Date.now();
    rows = rows.map((row) =>
      noticeId === null || row.noticeId === noticeId ? applyMark(row, mark, at) : row,
    );
    state = shown();
    for (const listener of listeners) listener();
  };
  return {
    instance: 1,
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    resume: nothing,
    pause: nothing,
    stop: nothing,
    refresh: () => Promise.resolve(),
    retryMarks: nothing,
    mark(noticeId, mark) {
      apply(mark, noticeId);
      return Promise.resolve(true);
    },
    markAllRead: () => apply("read", null),
  };
}

/**
 * The questions notices-answer's agents asked, less each one the sample's outbox saved an answer to, as the relay lists
 * them. Any other sample has none.
 */
export function createSampleQuestions(
  demo: string | null,
  outbox: Pick<WriteOutbox, "state">,
): OpenQuestionStore {
  const asked = demo === "notices-answer" ? ["q-return", "q-album"] : [];
  const askedAtMs = Date.now() - 60_000;
  let read = 1;
  const list = (asOf: number): OpenQuestionList => {
    const answered = new Set(
      outbox
        .state()
        .records.flatMap(({ stage, write }) =>
          stage === "saved" && write.operation === "reply" && write.args.resolves
            ? [write.args.resolves.messageId]
            : [],
        ),
    );
    return {
      questions: asked
        .filter((messageId) => !answered.has(messageId))
        .map((messageId) => ({
          workspaceId: sampleScope.workspaceId,
          threadId: "t-planning",
          messageId,
          askedAtMs,
        })),
      truncated: false,
      confirmed: true,
      asOf,
      problem: null,
      unsupported: false,
    };
  };
  let state = list(read);
  const listeners = new Set<() => void>();
  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    want: () => nothing,
    // It answers a moment later, as a server would.
    reread() {
      const id = (read += 1);
      setTimeout(() => {
        if (id !== read) return;
        state = list(id);
        for (const listener of listeners) listener();
      }, 300);
      return id;
    },
    pause: nothing,
    resume: nothing,
    stop: nothing,
  };
}
