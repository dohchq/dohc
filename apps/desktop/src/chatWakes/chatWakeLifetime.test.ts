import { describe, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import { ChatWakeMissingError, type ChatWakeClient } from "./chatWakeClient";
import type { ChatWakeWorkspace } from "./chatWakeConsumer";
import type { ChatWakeIntent, ChatWakeIntents } from "./chatWakeIntents";
import {
  chatWakeBackoffMs,
  createChatWakeLifetime,
  type ChatWakeLifetimeDeps,
  type ChatWakeSession,
} from "./chatWakeLifetime";

// The relay, the intent store, and the workspace are fakes. Each wait is on a
// barrier: a read parking, or a report.

const WAKE = `wake-${"a".repeat(32)}`;

function session(scope: string) {
  let current = true;
  const value = {
    account: { scope, userId: "ana", installId: "mac" },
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

const pending: ChatWakeIntent = {
  account: "A",
  userId: "ana",
  installId: "mac",
  wakeId: WAKE,
  generation: 1,
  workspaceId: "ws",
  threadId: "t1",
  messageId: "m1",
  prerequisiteMessageId: null,
  candidate,
  phase: "claim-pending",
};

/** A relay whose reads park until aborted, and which has no wake to claim. */
function fakeRelay() {
  const reads: string[] = [];
  const watchers: Array<{ at: number; resolve: () => void }> = [];
  const client = (wakeSession: ChatWakeSession): ChatWakeClient => ({
    replaceRunners: async () => undefined,
    async waitWakes(_input, signal) {
      reads.push(wakeSession.account.scope);
      for (const watcher of watchers) if (reads.length >= watcher.at) watcher.resolve();
      return await new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
    async claimWake() {
      throw new ChatWakeMissingError();
    },
    async confirmQueued() {
      throw new ChatWakeMissingError();
    },
  });
  return {
    reads,
    client,
    untilReads: (at: number) =>
      reads.length >= at
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            watchers.push({ at, resolve });
          }),
  };
}

function memoryIntents(initial: ChatWakeIntent[]): ChatWakeIntents {
  let rows = initial;
  const same = (a: ChatWakeIntent, b: ChatWakeIntent) =>
    a.account === b.account && a.installId === b.installId && a.wakeId === b.wakeId;
  return {
    list: async () => [...rows],
    save: async (intent) => {
      rows = [...rows.filter((row) => !same(row, intent)), intent];
    },
    remove: async (intent) => {
      rows = rows.filter((row) => !same(row, intent));
    },
  };
}

const readyWorkspace: ChatWakeWorkspace = {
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
};

describe("rows a person sees", () => {
  it("takes rows back when another account signs in", async () => {
    const reported = deferred<void>();
    const cleared = deferred<void>();
    const relay = fakeRelay();
    const clear = vi.fn(() => cleared.resolve());
    const deps: ChatWakeLifetimeDeps = {
      intents: memoryIntents([pending]),
      roster: {
        reconcile: async () => undefined,
        withdraw: async () => undefined,
        check: async () => undefined,
        stop: async () => undefined,
      },
      client: relay.client,
      openWorkspace: async () => readyWorkspace,
      // A backoff parks until its consumer stops.
      sleep: (_ms, signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        }),
      backoffMs: chatWakeBackoffMs,
      nowMs: () => 0,
      report: () => reported.resolve(),
      clear,
      log: () => undefined,
    };
    const lifetime = createChatWakeLifetime(deps);
    const a = session("A");
    lifetime.credentialsChanged(a, true);
    lifetime.start();
    await reported.promise;
    await relay.untilReads(1);
    a.end();
    lifetime.credentialsChanged(session("B"), true);
    await cleared.promise;
    await relay.untilReads(2);
    expect(relay.reads).toEqual(["A", "B"]);
    expect(clear).toHaveBeenCalledExactlyOnceWith("ws", "dropped");
    await lifetime.stop();
  });
});
