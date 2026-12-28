import type {
  AgentThreadQuestionBox,
  AgentThreadAnswers,
  T3CodeAccess,
} from "../ipc/contracts/agentThreads";
import type { AgentThreadTool } from "./forwarding";
import {
  T3CodeError,
  answerT3CodeQuestion,
  canvasConversation,
  canvasChildren,
  listT3CodeThreadActivity,
  lookAtT3CodeThread,
  listT3CodeModels,
  listT3CodeProjects,
  listT3CodeThreads,
  openT3CodeSession,
  readT3CodeAddress,
  readT3CodeQuestion,
  readT3CodeRun,
  readT3CodeThread,
  sendToT3CodeThread,
  signInToT3Code,
  startT3CodeThread,
  t3CodeThreadLink,
  type T3CodeAnswered,
  type T3CodeRun,
  type T3CodeSession,
  type T3CodeThreadState,
} from "./t3Code";
import { T3CodeSignInNotKept, type T3CodeSignInStore } from "./t3CodeSignInStore";

// What these say is about one thread, run or question, and not about the session.
const ABOUT_ONE_THREAD: readonly string[] = [
  "thread-gone",
  "run-gone",
  "needs-more-access",
  "question-answered",
  "question-closed",
];

// dohc's one connection to T3 Code on this computer: the kept sign-in, and a
// session opened with it when a call needs one. A session ends on T3 Code's
// side when T3 Code restarts or the person revokes dohc there, so a call that
// fails drops the session and the next call opens another.

export interface T3CodeConnection extends AgentThreadTool {
  /** False when this computer cannot encrypt the sign-in, so dohc does not connect. */
  canKeep(): boolean;
  /** When dohc's sign-in runs out, or null when dohc has none. */
  signedInUntil(): Promise<number | null>;
  /** What the person allowed in dohc. Null when dohc has no sign-in, or they chose on T3 Code's page. */
  access(): Promise<T3CodeAccess | null>;
  /** Whether dohc can make its own sign-in code here, so the person need not leave dohc to allow it. */
  canAllowHere(): boolean;
  /**
   * Gets and keeps dohc's sign-in. With `access`, the person already said
   * yes in dohc: dohc makes its own sign-in code and approves with it. With
   * none, `open` shows the person T3 Code's own page. Rejects when they
   * decline, cancel, or do not answer in time, when dohc's own code could not
   * be made or was not taken, and when this computer cannot encrypt the sign-in.
   */
  signIn(input: {
    open(url: string): void | Promise<void>;
    signal?: AbortSignal;
    access?: T3CodeAccess | null;
  }): Promise<void>;
  projects(): ReturnType<typeof listT3CodeProjects>;
  models(): ReturnType<typeof listT3CodeModels>;
  threads(input: Parameters<typeof listT3CodeThreads>[1]): ReturnType<typeof listT3CodeThreads>;
  conversation(threadId: string, signal?: AbortSignal): ReturnType<typeof canvasConversation>;
  children(
    projectId: string,
    parent: string,
    signal?: AbortSignal,
  ): ReturnType<typeof canvasChildren>;
  activity(
    input: Parameters<typeof listT3CodeThreadActivity>[1],
    signal?: AbortSignal,
  ): ReturnType<typeof listT3CodeThreadActivity>;
  look(threadId: string, signal?: AbortSignal): ReturnType<typeof lookAtT3CodeThread>;
  startThread(input: Parameters<typeof startT3CodeThread>[1]): Promise<{ id: string }>;
  thread(threadId: string, signal?: AbortSignal): Promise<T3CodeThreadState>;
  /** Where one run of a thread stands, asked by its id. */
  run(threadId: string, runId: string, signal?: AbortSignal): Promise<T3CodeRun["state"]>;
  /** The question box that waits on the person in a thread. */
  question(threadId: string, requestId: string): Promise<AgentThreadQuestionBox>;
  /** Answers it. The first answer wins, here or in T3 Code. */
  answer(threadId: string, requestId: string, answers: AgentThreadAnswers): Promise<T3CodeAnswered>;
  /** The link that opens a thread in T3 Code's own window. It needs no sign-in. */
  threadLink(threadId: string): Promise<string>;
  /**
   * Drops dohc's sign-in. T3 Code gives a client no way to revoke its own
   * entry, so that entry stays until the person revokes it in T3 Code.
   */
  forget(): Promise<void>;
}

export function createT3CodeConnection(dependencies: {
  /** T3 Code's own folder, `.t3` in the person's home, where it keeps the file that names its server. */
  home: string;
  store: T3CodeSignInStore;
  fetch?: typeof fetch;
  /** Makes dohc's own sign-in code with T3 Code's program. Without it, only T3 Code's page allows dohc. */
  codes?: {
    available(): boolean;
    make(access: T3CodeAccess, signal: AbortSignal): Promise<string>;
  };
}): T3CodeConnection {
  const { store, codes } = dependencies;
  let opening: Promise<T3CodeSession> | null = null;
  // Each change to the kept sign-in: a new one saved, or the kept one dropped.
  // The count moves when a change starts, so a call made before it cannot
  // drop what it keeps. A session opens only after the changes before it end.
  let changes = 0;
  let changing: Promise<unknown> = Promise.resolve();

  const address = async () => {
    const found = await readT3CodeAddress(dependencies.home);
    if (found === null)
      throw new T3CodeError("not-running", "T3 Code is not running on this computer.");
    return found;
  };

  const drop = () => {
    const ended = opening;
    opening = null;
    void ended?.then(
      (session) => session.close(),
      () => undefined,
    );
  };

  // Serialize saves and clears so an earlier save cannot bring back a forgotten sign-in.
  const change = <T>(work: () => Promise<T>): Promise<T> => {
    changes += 1;
    drop();
    const done = changing.then(work, work);
    changing = done.catch(() => undefined);
    return done;
  };

  const open = async (): Promise<T3CodeSession> => {
    await changing;
    const signIn = await store.load();
    if (signIn === null) throw new T3CodeError("not-allowed", "dohc is not allowed in T3 Code.");
    const origin = await address();
    return openT3CodeSession({ origin, signIn, fetch: dependencies.fetch });
  };

  async function use<T>(
    call: (session: T3CodeSession) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const made = changes;
    const current = (opening ??= open());
    let opened = false;
    try {
      const session = await current;
      opened = true;
      return await call(session);
    } catch (error) {
      // Other calls may be using the session, so it ends only when it may be at fault.
      // A read its caller no longer needs says nothing of the session. One stopped for being late may.
      const unneeded = opened && signal?.aborted && !(signal.reason instanceof T3CodeError);
      const fine =
        unneeded || (error instanceof T3CodeError && ABOUT_ONE_THREAD.includes(error.problem));
      if (opening === current && !fine) drop();
      // T3 Code no longer takes this sign-in, so dohc keeps it no longer.
      if (error instanceof T3CodeError && error.problem === "not-allowed" && made === changes)
        await change(() => store.clear());
      throw error;
    }
  }

  return {
    forward: ({ stillGoes, ...input }) =>
      use(async (session) =>
        stillGoes && !stillGoes() ? ("held" as const) : sendToT3CodeThread(session, input),
      ),
    canKeep: () => store.canKeep(),
    signedInUntil: async () => (await store.load())?.expiresAtMs ?? null,
    access: async () => (await store.load())?.access ?? null,
    canAllowHere: () => codes?.available() === true,
    async signIn(input) {
      // Asked before the person is sent to T3 Code, not after they allow dohc.
      if (!store.canKeep()) throw new T3CodeSignInNotKept();
      const access = input.access ?? null;
      if (access !== null && !codes)
        throw new T3CodeError(
          "cannot-allow-here",
          "dohc could not make its own sign-in code in T3 Code.",
        );
      const origin = await address();
      const signIn = await signInToT3Code({
        origin,
        open: input.open,
        signal: input.signal,
        fetch: dependencies.fetch,
        ...(access === null
          ? {}
          : { approve: { access, code: (signal) => codes!.make(access, signal) } }),
      });
      // The person can cancel while the sign-in waits behind another change.
      // A cancelled sign-in is not kept, and what dohc had stays.
      const cancelled = () => {
        if (input.signal?.aborted)
          throw new T3CodeError("not-allowed", "The sign-in to T3 Code was cancelled.");
      };
      cancelled();
      await change(async () => {
        cancelled();
        await store.save(signIn);
      });
    },
    projects: () => use(listT3CodeProjects),
    models: () => use(listT3CodeModels),
    threads: (input) => use((session) => listT3CodeThreads(session, input)),
    conversation: (id, signal) => use((session) => canvasConversation(session, id, signal), signal),
    children: (projectId, parent, signal) =>
      use((session) => canvasChildren(session, projectId, parent, signal), signal),
    activity: (input, signal) =>
      use((session) => listT3CodeThreadActivity(session, input, signal), signal),
    look: (threadId, signal) =>
      use((session) => lookAtT3CodeThread(session, threadId, signal), signal),
    startThread: (input) => use((session) => startT3CodeThread(session, input)),
    thread: (threadId, signal) =>
      use((session) => readT3CodeThread(session, threadId, signal), signal),
    run: (threadId, runId, signal) =>
      use((session) => readT3CodeRun(session, { threadId, runId }, signal), signal),
    question: (threadId, requestId) =>
      use((session) => readT3CodeQuestion(session, { threadId, requestId })),
    answer: (threadId, requestId, answers) =>
      use((session) => answerT3CodeQuestion(session, { threadId, requestId, answers })),
    threadLink: async (threadId) =>
      t3CodeThreadLink({ origin: await address(), threadId, fetch: dependencies.fetch }),
    forget: () => change(() => store.clear()),
  };
}
