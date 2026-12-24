import type { ServerProblemKind } from "@dohc/interface-words/account";
import { OpenQuestions, type OpenQuestion } from "@dohc/workspace-contracts/phone-reads";
import type { SignIn } from "./account";
import { okAnswer, parse } from "./api";
import { requestGenerations, ServerError, shownProblem, type ServerClient } from "./client";

// The open questions the account's own agents asked, across the workspaces that show on the phone, as the server lists
// them: IDs and times, in memory only. A question on it still needs a read of its thread before the phone shows or
// answers it (src/notices/decisionStack.ts).

/** How often the list is read again while something on screen wants it. */
export const OPEN_QUESTIONS_RECHECK_MS = 30_000;
/** How long the list outlives the last screen that wanted it, so one opening over another reads nothing again. */
const LINGERS_MS = 1_000;

export interface OpenQuestionList {
  /** The last asked first. */
  readonly questions: readonly OpenQuestion[];
  /** The server has, or may have, more than it lists. */
  readonly truncated: boolean;
  /** The latest read to finish answered, so no questions means none. */
  readonly confirmed: boolean;
  /** The number of the read that answered with `questions`, or 0 before one has. */
  readonly asOf: number;
  /** Why the latest read failed, or null. */
  readonly problem: ServerProblemKind | null;
  /** The server is older than this list. */
  readonly unsupported: boolean;
}

export interface OpenQuestionStore {
  state(): OpenQuestionList;
  subscribe(listener: () => void): () => void;
  /** Reads the list, and reads it again every so often, until released. With nothing wanting it, it holds nothing. */
  want(): () => void;
  /** Reads the list again, and answers that read's number: a list `asOf` it or later holds everything before now. */
  reread(): number;
  pause(): void;
  resume(): void;
  stop(): void;
}

export const NO_QUESTIONS: OpenQuestionList = {
  questions: [],
  truncated: false,
  confirmed: false,
  asOf: 0,
  problem: null,
  unsupported: false,
};

export const readOpenQuestions = (
  client: ServerClient,
  signal: AbortSignal,
): Promise<OpenQuestions> =>
  client.send(
    "GET",
    "/sync/account/open-questions",
    (body) => parse(OpenQuestions, okAnswer(body)),
    undefined,
    { signal },
  );

export function createOpenQuestions(options: {
  readonly signIn: Pick<SignIn, "client" | "isCurrent">;
  readonly recheckMs?: number;
}): OpenQuestionStore {
  const { signIn } = options;
  const recheckMs = options.recheckMs ?? OPEN_QUESTIONS_RECHECK_MS;
  const reads = requestGenerations();
  const listeners = new Set<() => void>();
  let state = NO_QUESTIONS;
  let wants = 0;
  let paused = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let leaving: ReturnType<typeof setTimeout> | null = null;

  const set = (next: OpenQuestionList) => {
    state = next;
    for (const listener of listeners) listener();
  };
  /** Nothing wants the list any more, so it holds nothing that could be old when something does. */
  const drop = () => {
    if (leaving !== null) clearTimeout(leaving);
    leaving = null;
    idle();
    reads.abort();
    if (state !== NO_QUESTIONS) set(NO_QUESTIONS);
  };
  const idle = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const running = () =>
    (wants > 0 || leaving !== null) && !paused && !stopped && signIn.isCurrent();

  function read(): number {
    idle();
    const { id, signal } = reads.nextAbortable();
    if (!running()) {
      // Whatever it holds may be old by the time it's wanted again.
      reads.abort();
      if (state.confirmed) set({ ...state, confirmed: false });
      return id;
    }
    const settle = (next: OpenQuestionList) => {
      if (!reads.isLatest(id) || !running()) return;
      // A server without the list won't grow one while the app is open.
      if (!next.unsupported) timer = setTimeout(read, recheckMs);
      set(next);
    };
    void readOpenQuestions(signIn.client, signal).then(
      ({ questions, truncated }) =>
        settle({
          questions,
          truncated,
          confirmed: true,
          asOf: id,
          problem: null,
          unsupported: false,
        }),
      (error: unknown) => {
        if (error instanceof ServerError && error.problem === "not-found")
          return settle({ ...NO_QUESTIONS, unsupported: true });
        const problem = shownProblem(error);
        if (problem !== null) settle({ ...state, confirmed: false, problem, unsupported: false });
      },
    );
    return id;
  }

  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    want() {
      wants += 1;
      if (leaving !== null) clearTimeout(leaving);
      else if (wants === 1) read();
      leaving = null;
      let wanted = true;
      return () => {
        if (!wanted) return;
        wanted = false;
        wants -= 1;
        if (wants > 0 || stopped) return;
        // Paused, it has no read under way to hand on, and the next screen to want it starts one.
        if (paused) drop();
        else leaving = setTimeout(drop, LINGERS_MS);
      };
    },
    reread: read,
    pause() {
      paused = true;
      if (leaving !== null) return drop();
      idle();
      reads.abort();
      if (state.confirmed) set({ ...state, confirmed: false });
    },
    resume() {
      if (!paused) return;
      paused = false;
      if (wants > 0) read();
    },
    stop() {
      stopped = true;
      if (leaving !== null) clearTimeout(leaving);
      idle();
      reads.abort();
    },
  };
}
