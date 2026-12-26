import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ChatRunnerDeclaration } from "@dohc/workspace-contracts/chat-wakes";
import type { Agent } from "../settings/userSettings";
import { createTestScratch } from "../workspaces/testTemp";
import { chatWakeSession } from "../testing/chatWakeSession";
import { deferred } from "../testing/deferred";
import { createChatRunnerLedger } from "./chatRunnerLedger";
import { createChatRunnerRoster, type ChatRunnerRosterDeps } from "./chatRunnerRoster";

// The server and settings are fakes. A held PUT waits on a gate, never on time.

type AgentRow = Pick<Agent, "id" | "name" | "enabled" | "launch">;
const runner = (over: Partial<AgentRow> = {}): AgentRow => ({
  id: "default",
  name: "Claude",
  enabled: true,
  launch: { command: "agent run" },
  ...over,
});

type Put = { scope: string; workspaceId: string; declaration: ChatRunnerDeclaration };

/** The server's runner rows by account and workspace. */
function fakeServer() {
  const puts: Put[] = [];
  const rows = new Map<string, ChatRunnerDeclaration["runners"]>();
  const holds: Array<() => Promise<void>> = [];
  let inFlight = 0;
  let mostInFlight = 0;
  const client: ChatRunnerRosterDeps["client"] = (wakeSession) => ({
    async replaceRunners(workspaceId, declaration) {
      const scope = wakeSession.account.scope;
      puts.push({ scope, workspaceId, declaration });
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      await holds.shift()?.();
      rows.set(JSON.stringify([scope, workspaceId]), declaration.runners);
      inFlight -= 1;
    },
  });
  return {
    puts,
    client,
    mostInFlight: () => mostInFlight,
    row: (scope: string, workspaceId: string) => rows.get(JSON.stringify([scope, workspaceId])),
    /** The next PUT waits until `release`, and resolves `entered` once it is in flight. */
    hold() {
      const entered = deferred<void>();
      const release = deferred<void>();
      holds.push(async () => {
        entered.resolve();
        await release.promise;
      });
      return { entered, release };
    },
  };
}

async function setup() {
  const server = fakeServer();
  const ledger = createChatRunnerLedger(
    join(await createTestScratch("dohc-roster-"), "ledger.json"),
  );
  const owned: Record<string, string[]> = { A: ["ws1", "ws2"] };
  let agents: AgentRow[] = [runner(), { id: "mine", name: "Mine", enabled: true }];
  // A retry and the hourly due check wait until the roster stops.
  const untilStopped = (_ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  const deps: ChatRunnerRosterDeps = {
    ledger,
    client: vi.fn(server.client),
    workspaces: (wakeSession) => owned[wakeSession.account.scope] ?? [],
    agents: async () => agents,
    computerLabel: () => "Mac",
    sleep: untilStopped,
    backoffMs: (failures) => 1_000 * failures,
    refused: vi.fn(),
    accepted: vi.fn(),
    ledgerUnreadable: vi.fn(),
    clearLedgerUnreadable: vi.fn(),
    log: vi.fn(),
  };
  return {
    server,
    ledger,
    owned,
    deps,
    roster: createChatRunnerRoster(deps),
    setAgents: (next: AgentRow[]) => {
      agents = next;
    },
  };
}

const MINE = [{ agentId: "mine", displayName: "Mine" }];
const declared = (runners: ChatRunnerDeclaration["runners"]): ChatRunnerDeclaration => ({
  installId: "mac",
  computerLabel: "Mac",
  runners,
  agents: MINE,
});
/** Takes back everything this computer declared in a workspace: no runners, and no list of its agents. */
const WITHDRAWN: ChatRunnerDeclaration = { installId: "mac", computerLabel: "Mac", runners: [] };
const CLAUDE_ON = [{ agentId: "default", displayName: "Claude", enabled: true }];
const CLAUDE_OFF = [{ agentId: "default", displayName: "Claude", enabled: false }];

describe("publishing this computer's agents", () => {
  it("never lets an older declaration land after a newer one, and shares one pass between calls made before it starts", async () => {
    const r = await setup();
    r.owned.A = ["ws1"];
    const a = chatWakeSession("A", "user-A");
    const held = r.server.hold();
    const first = r.roster.reconcile(a);
    await held.entered.promise;
    r.setAgents([runner({ enabled: false })]);
    const second = r.roster.reconcile(a);
    const third = r.roster.reconcile(a);
    expect(third).toBe(second);
    held.release.resolve();
    await Promise.all([first, second]);
    expect(r.server.puts.map((put) => put.declaration.runners)).toEqual([CLAUDE_ON, CLAUDE_OFF]);
    expect(r.server.mostInFlight()).toBe(1);
    expect(r.server.row("A", "ws1")).toEqual(CLAUDE_OFF);
  });
});

describe("withdrawing an account that left", () => {
  it("withdraws with the leaving account's own token, before the next account publishes", async () => {
    const r = await setup();
    r.owned.B = ["ws9"];
    const a = chatWakeSession("A", "user-A");
    await r.roster.reconcile(a);
    a.end();
    const b = chatWakeSession("B", "user-B");
    const withdrawn = r.roster.withdraw(a);
    const published = r.roster.reconcile(b);
    await Promise.all([withdrawn, published]);
    expect(r.server.puts.slice(2)).toEqual([
      { scope: "A", workspaceId: "ws1", declaration: WITHDRAWN },
      { scope: "A", workspaceId: "ws2", declaration: WITHDRAWN },
      { scope: "B", workspaceId: "ws9", declaration: declared(CLAUDE_ON) },
    ]);
    expect(r.deps.client).toHaveBeenNthCalledWith(2, a);
    expect(r.deps.client).toHaveBeenLastCalledWith(b);
    expect(await r.ledger.list()).toEqual([{ account: "B", installId: "mac", workspaceId: "ws9" }]);
  });
});
