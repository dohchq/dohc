import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatWakeView } from "@dohc/workspace-contracts/chat-wakes";
import { RelayUnauthorizedError } from "@dohc/workspace-contracts/relay";
import { deferred } from "../testing/deferred";
import {
  ChatWakeMissingError,
  type ChatWakeClient,
  type ChatWakePageAnswer,
} from "./chatWakeClient";
import type { ChatWakeWorkspace } from "./chatWakeConsumer";
import {
  ChatWakeIntentsUnreadableError,
  type ChatWakeIntent,
  type ChatWakeIntents,
} from "./chatWakeIntents";
import {
  chatWakeBackoffMs,
  createChatWakeLifetime,
  type ChatWakeLifetimeDeps,
  type ChatWakeSession,
} from "./chatWakeLifetime";
import type { ChatRunnerRoster } from "./chatRunnerRoster";

// The relay, the intent store, and the workspace are fakes. Each wait is on a
// barrier: a read parking or ending, a report, a gate the test opens, or a
// pass the test awaits. The lifetime's transitions run on a promise chain, so
// a test lets one run (a barrier, or one event-loop turn where it proves an
// absence) before it changes the session again or stops.

afterEach(() => {
  vi.useRealTimers();
});

const WAKE = `wake-${"a".repeat(32)}`;

/** One event-loop turn: every step already queued runs. Used only to show that something did not happen. */
const turn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

function session(scope: string, installId = "mac") {
  let current = true;
  const value = {
    account: { scope, userId: "ana", installId },
    relay: { baseUrl: "https://relay.test", token: `token-${scope}` },
    isCurrent: () => current,
    unauthorized: vi.fn(() => {
      current = false;
    }),
    end: () => {
      current = false;
    },
  } satisfies ChatWakeSession & { end(): void };
  return value;
}

const candidate = {
  installId: "mac",
  agentId: "default",
  label: "Mac",
  matched: { handle: "claude" },
};

function intentOf(phase: ChatWakeIntent["phase"], scope = "A"): ChatWakeIntent {
  return {
    account: scope,
    userId: "ana",
    installId: "mac",
    wakeId: WAKE,
    generation: 1,
    workspaceId: "ws",
    threadId: "t1",
    messageId: "m1",
    prerequisiteMessageId: null,
    candidate,
    phase,
  };
}

const view = (state: ChatWakeView["state"]): ChatWakeView => ({
  wakeId: WAKE,
  workspaceId: "ws",
  messageId: "m1",
  threadId: "t1",
  generation: 1,
  state,
  prerequisiteMessageId: null,
  winnerLabel: "Mac",
});

function fakeRelay() {
  const reads: string[] = [];
  const aborted: string[] = [];
  const watchers: Array<{ count: () => number; at: number; resolve: () => void }> = [];
  const notify = () => {
    for (const watcher of [...watchers]) {
      if (watcher.count() < watcher.at) continue;
      watchers.splice(watchers.indexOf(watcher), 1);
      watcher.resolve();
    }
  };
  const until = (count: () => number, at: number) =>
    count() >= at
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          watchers.push({ count, at, resolve });
        });
  const pages: ChatWakePageAnswer[] = [];
  const firstRead = new Map<string, () => Promise<never>>();
  const claims: string[] = [];
  const confirms: Array<() => Promise<ChatWakeView>> = [];
  let wins = false;
  const client = (wakeSession: ChatWakeSession): ChatWakeClient => ({
    replaceRunners: async () => undefined,
    async waitWakes(_input, signal) {
      const scope = wakeSession.account.scope;
      const refusal = firstRead.get(scope);
      if (refusal) {
        firstRead.delete(scope);
        return await refusal();
      }
      const page = pages.shift();
      if (page) return page;
      reads.push(scope);
      notify();
      return await new Promise<never>((_, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted.push(scope);
            notify();
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
    },
    async claimWake() {
      claims.push(wakeSession.account.scope);
      if (!wins) throw new ChatWakeMissingError();
      return { won: true, wake: view("claimed") };
    },
    async confirmQueued() {
      const next = confirms.shift();
      if (!next) throw new ChatWakeMissingError();
      return await next();
    },
  });
  return {
    reads,
    aborted,
    pages,
    firstRead,
    claims,
    confirms,
    client,
    untilReads: (count: number) => until(() => reads.length, count),
    untilAborted: (count: number) => until(() => aborted.length, count),
    winClaims: () => {
      wins = true;
    },
  };
}

function memoryIntents(rows: ChatWakeIntent[] = []) {
  const state = {
    rows,
    unreadable: false,
    listGate: null as Promise<void> | null,
    listEntered: deferred<void>(),
    lists: 0,
  };
  const same = (a: ChatWakeIntent, b: ChatWakeIntent) =>
    a.account === b.account && a.installId === b.installId && a.wakeId === b.wakeId;
  const check = () => {
    if (state.unreadable) throw new ChatWakeIntentsUnreadableError();
  };
  const store: ChatWakeIntents = {
    list: async () => {
      state.lists += 1;
      const gate = state.listGate;
      state.listGate = null;
      if (gate) {
        state.listEntered.resolve();
        await gate;
      }
      check();
      return [...state.rows];
    },
    save: async (intent) => {
      check();
      state.rows = [...state.rows.filter((row) => !same(row, intent)), intent];
    },
    remove: async (intent) => {
      check();
      state.rows = state.rows.filter((row) => !same(row, intent));
    },
  };
  return { state, store };
}

function readyWorkspace(over: Partial<ChatWakeWorkspace> = {}): ChatWakeWorkspace {
  return {
    current: () => true,
    requestSync: () => undefined,
    message: async () => ({
      id: "m1",
      workspaceId: "ws",
      threadId: "t1",
      author: { kind: "human", displayName: "Ana" },
      authorUserId: "ana",
    }),
    threadVisibility: async () => "visible",
    decisions: async () => [],
    agent: async () => ({ name: "Claude", enabled: true, launch: true, admitted: true }),
    recordTrigger: async () => true,
    dispatch: () => undefined,
    release: async () => undefined,
    ...over,
  };
}

function fakeRoster(relay: ReturnType<typeof fakeRelay>) {
  const calls: Array<{ kind: "reconcile" | "withdraw"; scope: string; readerStopped: boolean }> =
    [];
  const watchers: Array<{ at: number; resolve: () => void }> = [];
  let withdrawal: Promise<void> = Promise.resolve();
  const record = (kind: "reconcile" | "withdraw", wakeSession: ChatWakeSession) => {
    calls.push({
      kind,
      scope: wakeSession.account.scope,
      readerStopped: relay.aborted.includes(wakeSession.account.scope),
    });
    for (const watcher of [...watchers]) {
      if (calls.length < watcher.at) continue;
      watchers.splice(watchers.indexOf(watcher), 1);
      watcher.resolve();
    }
  };
  const roster = {
    reconcile: async (wakeSession: ChatWakeSession) => {
      record("reconcile", wakeSession);
    },
    withdraw: (wakeSession: ChatWakeSession) => {
      record("withdraw", wakeSession);
      return withdrawal;
    },
    check: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
  } satisfies ChatRunnerRoster;
  return {
    calls,
    roster,
    untilCalls: (at: number) =>
      calls.length >= at
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            watchers.push({ at, resolve });
          }),
    hangWithdrawals: () => {
      withdrawal = new Promise<void>(() => undefined);
    },
  };
}

function setup(over: Partial<ChatWakeLifetimeDeps> = {}, rows: ChatWakeIntent[] = []) {
  const relay = fakeRelay();
  const intents = memoryIntents(rows);
  const roster = fakeRoster(relay);
  const deps: ChatWakeLifetimeDeps = {
    intents: intents.store,
    roster: roster.roster,
    client: vi.fn(relay.client),
    openWorkspace: vi.fn(async () => null),
    // A backoff parks until its consumer stops.
    sleep: (_ms, signal) =>
      new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    backoffMs: chatWakeBackoffMs,
    nowMs: () => 0,
    report: vi.fn(),
    clear: vi.fn(),
    log: vi.fn(),
    ...over,
  };
  return { relay, intents, roster, deps, lifetime: createChatWakeLifetime(deps) };
}

describe("the chat wake lifetime", () => {
  it("starts the next account only after the old reader has stopped and drained", async () => {
    const w = setup();
    const gate = deferred<void>();
    w.intents.state.listGate = gate.promise;
    const a = session("A");
    w.lifetime.credentialsChanged(a, true);
    w.lifetime.start();
    await w.intents.state.listEntered.promise;
    expect(w.deps.client).toHaveBeenCalledExactlyOnceWith(a);
    const b = session("B");
    a.end();
    w.lifetime.credentialsChanged(b, true);
    await turn();
    // B waits for A's stop, which waits for A's recovery.
    expect(w.deps.client).toHaveBeenCalledOnce();
    gate.resolve();
    await w.relay.untilReads(1);
    expect(w.relay.reads).toEqual(["B"]);
    expect(w.deps.client).toHaveBeenLastCalledWith(b);
    await w.lifetime.stop();
  });

  it("ends only the session whose request got a 401", async () => {
    const w = setup();
    const a = session("A");
    w.relay.firstRead.set("A", async () => {
      throw new RelayUnauthorizedError();
    });
    const ended = deferred<void>();
    a.unauthorized.mockImplementation(() => {
      a.end();
      ended.resolve();
    });
    w.lifetime.credentialsChanged(a, true);
    w.lifetime.start();
    await ended.promise;
    const b = session("B");
    w.lifetime.credentialsChanged(b, true);
    await w.relay.untilReads(1);
    expect(w.relay.reads).toEqual(["B"]);
    expect(a.unauthorized).toHaveBeenCalledOnce();
    expect(b.unauthorized).not.toHaveBeenCalled();
    expect(w.deps.log).not.toHaveBeenCalledWith(expect.any(RelayUnauthorizedError));
    await w.lifetime.stop();
  });

  it("starts nothing after quit", async () => {
    const w = setup();
    w.lifetime.credentialsChanged(session("A"), true);
    w.lifetime.start();
    await w.relay.untilReads(1);
    await w.lifetime.stop();
    w.lifetime.credentialsChanged(session("B"), true);
    w.lifetime.retry();
    await w.lifetime.stop();
    expect(w.relay.reads).toEqual(["A"]);
    expect(w.relay.aborted).toEqual(["A"]);
  });

  it("refuses an install ID the relay can't take", async () => {
    const logged = deferred<void>();
    const w = setup({ log: vi.fn(() => logged.resolve()) });
    w.lifetime.credentialsChanged(session("A", "x".repeat(257)), true);
    w.lifetime.start();
    await logged.promise;
    await w.lifetime.stop();
    expect(w.deps.client).not.toHaveBeenCalled();
    expect(w.deps.log).toHaveBeenCalledOnce();
  });
});

describe("rows a person sees", () => {
  it("takes rows back at a settled sign-out", async () => {
    const reported = deferred<void>();
    const cleared = deferred<void>();
    const w = setup(
      {
        report: vi.fn(() => reported.resolve()),
        clear: vi.fn(() => cleared.resolve()),
        openWorkspace: vi.fn(async () => readyWorkspace()),
      },
      [intentOf("claim-pending")],
    );
    w.lifetime.credentialsChanged(session("A"), true);
    w.lifetime.start();
    await reported.promise;
    await w.relay.untilReads(1);
    w.lifetime.credentialsChanged(null, true);
    await cleared.promise;
    expect(w.deps.clear).toHaveBeenCalledExactlyOnceWith("ws", "dropped");
    await w.lifetime.stop();
  });

  it("takes rows back when another account signs in", async () => {
    const reported = deferred<void>();
    const cleared = deferred<void>();
    const w = setup(
      {
        report: vi.fn(() => reported.resolve()),
        clear: vi.fn(() => cleared.resolve()),
        openWorkspace: vi.fn(async () => readyWorkspace()),
      },
      [intentOf("claim-pending")],
    );
    const a = session("A");
    w.lifetime.credentialsChanged(a, true);
    w.lifetime.start();
    await reported.promise;
    await w.relay.untilReads(1);
    a.end();
    w.lifetime.credentialsChanged(session("B"), true);
    await cleared.promise;
    await w.relay.untilReads(2);
    expect(w.relay.reads).toEqual(["A", "B"]);
    expect(w.deps.clear).toHaveBeenCalledExactlyOnceWith("ws", "dropped");
    await w.lifetime.stop();
  });
});

describe("publishing and withdrawing this computer's agents", () => {
  const reconcile = (scope: string) => ({ kind: "reconcile", scope, readerStopped: false });
  const withdraw = (scope: string) => ({ kind: "withdraw", scope, readerStopped: true });

  it("withdraws an account that another one replaced after its reader stops, and before the next account publishes", async () => {
    const w = setup();
    const a = session("A");
    w.lifetime.credentialsChanged(a, true);
    w.lifetime.start();
    await w.relay.untilReads(1);
    a.end();
    w.lifetime.credentialsChanged(session("B"), true);
    await w.roster.untilCalls(3);
    expect(w.roster.calls).toEqual([reconcile("A"), withdraw("A"), reconcile("B")]);
    await w.lifetime.stop();
  });
});
