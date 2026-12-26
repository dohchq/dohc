import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  ChatWakeCandidate,
  ChatWakeView,
  WaitingChatWake,
} from "@dohc/workspace-contracts/chat-wakes";
import { deferred } from "../testing/deferred";
import { createTestScratch } from "../workspaces/testTemp";
import {
  ChatWakeMissingError,
  type ChatWakeClient,
  type ChatWakePageAnswer,
} from "./chatWakeClient";
import {
  createChatWakeConsumer,
  type ChatWakeAgent,
  type ChatWakeConsumerDeps,
  type ChatWakeMessage,
  type ChatWakeThreadVisibility,
} from "./chatWakeConsumer";
import {
  createChatWakeIntents,
  ChatWakeIntentsUnreadableError,
  type ChatWakeIntent,
} from "./chatWakeIntents";

const SCOPE = "https://dohc.test#https://relay.test#ana";
const WAKE = `wake-${"a".repeat(32)}`;

const candidate = (
  installId: string,
  over: Partial<ChatWakeCandidate> = {},
): ChatWakeCandidate => ({
  installId,
  agentId: "default",
  label: installId === "mac" ? "Mac" : "PC",
  matched: { handle: "claude" },
  ...over,
});

const human: ChatWakeMessage = {
  id: "m1",
  workspaceId: "ws",
  threadId: "t1",
  author: { kind: "human", displayName: "Ana" },
  authorUserId: "ana",
};

function intentOf(
  phase: ChatWakeIntent["phase"],
  over: Partial<ChatWakeIntent> = {},
): ChatWakeIntent {
  return {
    account: SCOPE,
    userId: "ana",
    installId: "mac",
    wakeId: WAKE,
    generation: 1,
    workspaceId: "ws",
    threadId: "t1",
    messageId: "m1",
    prerequisiteMessageId: null,
    candidate: candidate("mac"),
    phase,
    ...over,
  };
}

type Row = { view: ChatWakeView; candidates: ChatWakeCandidate[]; winner: string | null };

/** The relay's wake rows and routes, first-winner like the real store. */
function fakeRelay() {
  const rows = new Map<string, Row>();
  const pages: Array<(installId: string) => Promise<ChatWakePageAnswer>> = [];
  const calls = { waits: [] as number[], claims: [] as string[], confirms: [] as string[] };
  // Each runs after the relay commits, before the answer.
  const hooks: {
    claim?: () => Promise<void>;
    confirm?: () => Promise<void>;
  } = {};
  let parks = 0;
  let watchers: Array<{ parks: number; resolve: () => void }> = [];
  const untilParks = (count: number) =>
    count <= parks
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          watchers.push({ parks: count, resolve });
        });

  const waiting = (installId: string): WaitingChatWake[] =>
    [...rows.values()].flatMap((row) => {
      const mine = row.candidates.find((each) => each.installId === installId);
      return row.view.state === "waiting" && mine
        ? [{ ...row.view, state: "waiting" as const, candidate: mine }]
        : [];
    });

  const client: ChatWakeClient = {
    replaceRunners: async () => undefined,
    async waitWakes({ installId, since }, signal) {
      calls.waits.push(since);
      const page = pages.shift();
      if (page) return await page(installId);
      parks += 1;
      for (const watcher of watchers.filter((each) => each.parks <= parks)) watcher.resolve();
      watchers = watchers.filter((each) => each.parks > parks);
      return await new Promise<ChatWakePageAnswer>((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
    async claimWake(wakeId, installId) {
      calls.claims.push(installId);
      const row = rows.get(wakeId);
      const mine = row?.candidates.find((each) => each.installId === installId);
      if (!row || !mine) throw new ChatWakeMissingError();
      if (row.view.state === "waiting") {
        row.view = { ...row.view, state: "claimed", winnerLabel: mine.label };
        row.winner = installId;
      }
      await hooks.claim?.();
      return { won: row.winner === installId, wake: { ...row.view } };
    },
    async confirmQueued(wakeId, installId) {
      calls.confirms.push(installId);
      const row = rows.get(wakeId);
      if (!row || row.winner !== installId) throw new ChatWakeMissingError();
      if (row.view.state === "claimed" || row.view.state === "unconfirmed")
        row.view = { ...row.view, state: "queued" };
      await hooks.confirm?.();
      return { ...row.view };
    },
  };

  return {
    rows,
    calls,
    hooks,
    client,
    add(over: Partial<ChatWakeView> = {}, candidates = [candidate("mac")]) {
      const view: ChatWakeView = {
        wakeId: WAKE,
        workspaceId: "ws",
        messageId: "m1",
        threadId: "t1",
        generation: 1,
        state: "waiting",
        prerequisiteMessageId: null,
        winnerLabel: null,
        ...over,
      };
      rows.set(view.wakeId, { view, candidates, winner: null });
    },
    offer(cursor: number, before?: () => Promise<void>) {
      pages.push(async (installId) => {
        await before?.();
        return { cursor, wakes: waiting(installId) };
      });
    },
    answer(page: () => Promise<ChatWakePageAnswer>) {
      pages.push(page);
    },
    /** Resolves when a read next parks: everything before it was accounted for. */
    nextPark: () => untilParks(parks + 1),
    untilParks,
    parks: () => parks,
    state: (wakeId = WAKE) => rows.get(wakeId)?.view.state,
  };
}

function fakeComputer() {
  const local = {
    messages: new Map<string, ChatWakeMessage>([["m1", human]]),
    visibility: "visible" as ChatWakeThreadVisibility,
    agents: new Map<string, ChatWakeAgent>([
      ["default", { name: "Claude", enabled: true, launch: true, admitted: true }],
    ]),
    ledger: new Map<string, string>(),
    recorded: [] as boolean[],
    opened: 0,
    released: 0,
    dispatches: 0,
    hooks: {} as { record?: () => Promise<void> },
  };
  const open: ChatWakeConsumerDeps["openWorkspace"] = async (workspaceId) => {
    if (workspaceId !== "ws") return null;
    local.opened += 1;
    return {
      current: () => true,
      requestSync: () => undefined,
      message: async (_threadId, messageId) => local.messages.get(messageId) ?? null,
      threadVisibility: async () => local.visibility,
      decisions: async () => [],
      agent: async (agentId) => local.agents.get(agentId) ?? null,
      async recordTrigger({ triggerMessageId, threadId, agentId }) {
        const key = JSON.stringify(["ws", triggerMessageId, agentId]);
        const had = local.ledger.get(key);
        if (had !== undefined && had !== threadId)
          throw new Error("This message is queued for that agent in another thread.");
        local.ledger.set(key, threadId);
        local.recorded.push(had === undefined);
        await local.hooks.record?.();
        return had === undefined;
      },
      dispatch: () => {
        local.dispatches += 1;
      },
      release: async () => {
        local.released += 1;
      },
    };
  };
  return { local, open };
}

async function setup() {
  const file = join(await createTestScratch("chat-wakes-"), "chat-wakes.json");
  const relay = fakeRelay();
  const mac = fakeComputer();
  let current = true;
  const consumer = (over: Partial<ChatWakeConsumerDeps> = {}) => {
    const deps: ChatWakeConsumerDeps = {
      account: { scope: SCOPE, userId: "ana", installId: "mac" },
      isCurrent: () => current,
      client: relay.client,
      intents: createChatWakeIntents(file),
      openWorkspace: mac.open,
      // A backoff parks until the consumer stops, unless a test passes its own.
      sleep: vi.fn(
        (_ms: number, signal: AbortSignal) =>
          new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          }),
      ),
      backoffMs: (failures) => 1_000 * failures,
      nowMs: () => 0,
      onError: vi.fn(),
      onStuck: vi.fn(),
      ...over,
    };
    return { deps, consumer: createChatWakeConsumer(deps) };
  };
  /** Starts a consumer and resolves once it has accounted for everything before its next parked read. */
  const settled = async (over: Partial<ChatWakeConsumerDeps> = {}) => {
    const run = consumer(over);
    const parked = relay.nextPark();
    run.consumer.start();
    await parked;
    return run;
  };
  return {
    file,
    relay,
    mac,
    consumer,
    settled,
    intents: () => createChatWakeIntents(file).list(),
    setCurrent: (value: boolean) => {
      current = value;
    },
  };
}

describe("claiming a wake", () => {
  it("saves each phase before its effect and confirms after the trigger exists", async () => {
    const w = await setup();
    w.relay.add();
    w.relay.offer(1);
    w.relay.hooks.claim = async () => {
      expect(await w.intents()).toEqual([intentOf("claim-pending")]);
    };
    w.mac.local.hooks.record = async () => {
      expect(await w.intents()).toEqual([intentOf("won")]);
    };
    w.relay.hooks.confirm = async () => {
      expect(await w.intents()).toEqual([intentOf("recorded")]);
      expect(w.mac.local.dispatches).toBe(1);
    };
    const { consumer, deps } = await w.settled();
    expect(w.relay.calls.claims).toEqual(["mac"]);
    expect(w.mac.local.recorded).toEqual([true]);
    expect(w.relay.state()).toBe("queued");
    expect(await w.intents()).toEqual([]);
    expect(w.mac.local.released).toBe(w.mac.local.opened);
    expect(w.relay.calls.waits).toEqual([0, 1]);
    expect(deps.onError).not.toHaveBeenCalled();
    await consumer.stop();
  });

  type Change = (w: Awaited<ReturnType<typeof setup>>) => void;
  it.each<[string, Change]>([
    [
      "an agent's message",
      (w) =>
        w.mac.local.messages.set("m1", {
          ...human,
          author: { kind: "agent", displayName: "Claude" },
        }),
    ],
    [
      "another person's message",
      (w) => w.mac.local.messages.set("m1", { ...human, authorUserId: "ben" }),
    ],
    ["a message from the CLI", (w) => w.mac.local.messages.set("m1", { ...human, origin: "cli" })],
    [
      "a thread on a secret file",
      (w) => {
        w.mac.local.visibility = "hidden";
      },
    ],
    ["another computer's candidate", (w) => w.relay.add({}, [candidate("pc")])],
  ])("never claims for %s, even after a resume", async (_name, change) => {
    const w = await setup();
    w.relay.add();
    change(w);
    // A fake read that hands this computer another install's candidate, as a misbehaving relay could.
    const rows = [...w.relay.rows.values()];
    w.relay.answer(async () => ({
      cursor: 1,
      wakes: rows.map((row) => ({
        ...row.view,
        state: "waiting" as const,
        candidate: row.candidates[0]!,
      })),
    }));
    const { consumer } = await w.settled();
    await consumer.resume();
    expect(w.relay.calls.claims).toEqual([]);
    expect(w.mac.local.ledger.size).toBe(0);
    expect(await w.intents()).toEqual([]);
    expect(w.mac.local.released).toBe(w.mac.local.opened);
    await consumer.stop();
  });

  it("records on only the computer the frozen candidate names when two computers have the same agent ID", async () => {
    const w = await setup();
    const pc = fakeComputer();
    w.relay.add({}, [candidate("mac"), candidate("pc", { label: "PC" })]);
    const bothRead = deferred();
    let reads = 0;
    const together = async () => {
      if (++reads === 2) bothRead.resolve();
      await bothRead.promise;
    };
    w.relay.offer(1, together);
    w.relay.offer(1, together);
    const macRun = w.consumer();
    const pcRun = w.consumer({
      account: { scope: SCOPE, userId: "ana", installId: "pc" },
      openWorkspace: pc.open,
      intents: createChatWakeIntents(
        join(await createTestScratch("chat-wakes-pc-"), "chat-wakes.json"),
      ),
    });
    const parked = w.relay.untilParks(w.relay.parks() + 2);
    macRun.consumer.start();
    pcRun.consumer.start();
    await parked;
    expect(w.relay.calls.claims.toSorted()).toEqual(["mac", "pc"]);
    const winner = w.relay.rows.get(WAKE)!.winner;
    expect(w.mac.local.ledger.size + pc.local.ledger.size).toBe(1);
    expect((winner === "mac" ? w.mac : pc).local.ledger.size).toBe(1);
    expect(w.relay.calls.confirms).toEqual([winner]);
    await Promise.all([macRun.consumer.stop(), pcRun.consumer.stop()]);
  });
});

describe("the credential lifetime", () => {
  it.each(["the claim's answer", "the enqueue"] as const)(
    "lets nothing past %s once the account is no longer current, and its own lifetime finishes it once",
    async (boundary) => {
      const w = await setup();
      w.relay.add();
      w.relay.offer(1);
      const reached = deferred();
      const release = deferred();
      const hold = async () => {
        reached.resolve();
        await release.promise;
      };
      if (boundary === "the claim's answer") w.relay.hooks.claim = hold;
      if (boundary === "the enqueue") w.mac.local.hooks.record = hold;
      const { consumer } = w.consumer();
      consumer.start();
      await reached.promise;
      w.setCurrent(false);
      release.resolve();
      await consumer.stop();
      expect(w.relay.calls.claims).toEqual(["mac"]);
      expect(w.mac.local.recorded).toEqual(boundary === "the enqueue" ? [true] : []);
      expect(w.relay.calls.confirms).toEqual([]);
      expect(w.mac.local.released).toBe(w.mac.local.opened);

      const saved = await w.intents();
      w.setCurrent(true);
      const next = await w.settled({
        account: {
          scope: "https://dohc.test#https://relay.test#ben",
          userId: "ben",
          installId: "mac",
        },
      });
      await next.consumer.stop();
      expect(await w.intents()).toEqual(saved);

      w.mac.local.hooks = {};
      w.relay.hooks.claim = undefined;
      const again = await w.settled();
      expect(w.mac.local.ledger.size).toBe(1);
      expect(w.relay.state()).toBe("queued");
      expect(await w.intents()).toEqual([]);
      await again.consumer.stop();
    },
  );
});

describe("reading wakes", () => {
  it("reports a saved wake file that cannot be opened as unreadable", async () => {
    const directory = await createTestScratch("wakes-");
    await expect(createChatWakeIntents(directory).list()).rejects.toBeInstanceOf(
      ChatWakeIntentsUnreadableError,
    );
  });
  it("claims nothing and keeps the file when the saved intents can't be read", async () => {
    const w = await setup();
    await writeFile(w.file, "{broken");
    w.relay.add();
    w.relay.offer(1);
    const backoff = deferred();
    const { consumer, deps } = w.consumer({
      sleep: vi.fn(async () => {
        backoff.resolve();
      }),
    });
    const parked = w.relay.nextPark();
    consumer.start();
    await backoff.promise;
    await parked;
    expect(deps.onError).toHaveBeenCalledWith(expect.any(ChatWakeIntentsUnreadableError));
    expect(w.relay.calls.claims).toEqual([]);
    // The page was not accounted for, so the cursor stayed.
    expect(w.relay.calls.waits).toEqual([0, 0]);
    expect(await readFile(w.file, "utf8")).toBe("{broken");
    await consumer.stop();
  });
});
