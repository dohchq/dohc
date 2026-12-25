import { afterEach, describe, expect, it, vi } from "vitest";
import type { RelayAutomationPress } from "@dohc/workspace-contracts/relay";
import {
  createRelayedPressHost,
  type PressHostSeam,
  type RelayedPressFailure,
  type RelayedPressHost,
} from "@dohc/automation-executor/relayed-presses";
import { relayPressTransport } from "./relayedPresses";
import { SHARED_BUTTON_UNCHECKED } from "@dohc/automation-executor/button-presser";

const WORKSPACE = "ws-1";
const HASH = "0123456789abcdef";

const press = (id: string, state: "pending" | "accepted" = "pending"): RelayAutomationPress => ({
  hostPressId: id,
  definitionHash: HASH,
  state,
  automationId: "collection:Invoices#paid",
  collectionPath: "Invoices",
  recordId: "rec-12",
  pressedBy: "user-ana",
  createdAtMs: 1,
  confirmed: [],
});

function fakeRelay(options: {
  lists?: RelayAutomationPress[][];
  accept?: (ids: string[]) => string[];
}) {
  const lists = [...(options.lists ?? [])];
  const calls: Array<{ path: string; body: unknown }> = [];
  const waiters = new Set<() => void>();
  const changed = () => {
    for (const waiter of [...waiters]) waiter();
  };
  const fetchImpl = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      calls.push({ path: url.pathname, body });
      changed();
      const ok = (value: Record<string, unknown>) =>
        new Response(JSON.stringify({ ok: true, ...value }), { status: 200 });
      if (url.pathname.endsWith("/automation-presses")) {
        const next = lists.shift();
        if (next) return ok({ presses: next, inspections: [] });
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      }
      if (url.pathname.endsWith("/accept")) {
        const ids = body!.hostPressIds as string[];
        return ok({ accepted: options.accept ? options.accept(ids) : ids });
      }
      if (url.pathname.endsWith("/settle")) return ok({ state: "settled" });
      return new Response("{}", { status: 404 });
    },
  );
  const until = (condition: () => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (condition()) {
          waiters.delete(check);
          resolve();
        }
      };
      waiters.add(check);
      check();
    });
  return {
    connection: {
      baseUrl: "https://relay.test",
      token: "t",
      fetch: fetchImpl as unknown as typeof fetch,
    },
    calls,
    until,
    changed,
  };
}

function fakeHost(generation = 1) {
  let runs = true;
  let notify = () => undefined as void;
  let holds = 0;
  const events: string[] = [];
  const seam: PressHostSeam = {
    runsHere: async () => runs,
    stillRuns: () => runs,
    generation: () => (runs ? generation : null),
    hold: () => {
      if (!runs) return null;
      holds += 1;
      events.push("hold");
      return () => {
        holds -= 1;
        events.push("release");
        notify();
      };
    },
  };
  return {
    seam,
    events,
    held: () => holds,
    handOver: () => {
      runs = false;
    },
    notifying: (next: () => void) => {
      notify = next;
    },
  };
}

const hosts: RelayedPressHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.stop();
});

type PressInput = {
  automationId: string;
  definitionHash: string;
  recordId: string;
  pressId: string;
  pressedBy: string;
};

function hostWith(relay: ReturnType<typeof fakeRelay>, host = fakeHost()) {
  const failures: RelayedPressFailure[] = [];
  const presses: PressInput[] = [];
  const loop = createRelayedPressHost({
    workspaceId: WORKSPACE,
    host: host.seam,
    transport: async () => relayPressTransport(relay.connection, WORKSPACE, "laptop"),
    heldClaim: async () => null,
    press: async (input, watch) => {
      presses.push(input);
      host.events.push("press");
      const claimId = `claim-${input.pressId}`;
      watch(claimId);
      relay.changed();
      return { pressed: { busy: false, claimId, settled: null }, field: "Mark paid" };
    },
    inspect: async (ids) => ids.map(() => ({ kind: "unchecked", reason: SHARED_BUTTON_UNCHECKED })),
    notifyFailure: async (failure) => {
      failures.push(failure);
      relay.changed();
    },
    onError: () => undefined,
    delay: async () => undefined,
  });
  hosts.push(loop);
  return { loop, failures, presses };
}

const accepts = (relay: ReturnType<typeof fakeRelay>) =>
  relay.calls.filter((call) => call.path.endsWith("/accept"));
const settles = (relay: ReturnType<typeof fakeRelay>) =>
  relay.calls.filter((call) => call.path.endsWith("/settle"));

describe("relayed press host", () => {
  it("accepts at its host generation under a hold, runs the press as the verified user's, and settles it", async () => {
    const relay = fakeRelay({ lists: [[press("p1")]] });
    const host = fakeHost(7);
    const { loop, presses, failures } = hostWith(relay, host);
    loop.start();
    await relay.until(() => presses.length === 1);
    expect(presses).toEqual([
      {
        automationId: "collection:Invoices#paid",
        collectionPath: "Invoices",
        definitionHash: HASH,
        recordId: "rec-12",
        pressId: "p1",
        pressedBy: "user-ana",
        confirmed: [],
      },
    ]);
    expect(accepts(relay)[0]!.body).toEqual({
      installId: "laptop",
      generation: 7,
      hostPressIds: ["p1"],
    });
    host.notifying(relay.changed);
    loop.runSettled({ claimId: "claim-p1", outcome: "done", error: null });
    await relay.until(() => settles(relay).length === 1);
    expect(host.events).toEqual(["hold", "press", "release"]);
    expect(settles(relay)[0]!.body).toEqual({
      installId: "laptop",
      hostPressId: "p1",
      outcome: "done",
      error: null,
    });
    expect(failures).toEqual([]);
  });

  it("admits nothing once a handover begins, even after the relay accepted", async () => {
    const host = fakeHost();
    const relay = fakeRelay({
      lists: [[press("p1")]],
      accept: (ids) => {
        host.handOver();
        return ids;
      },
    });
    host.notifying(relay.changed);
    const { loop, presses } = hostWith(relay, host);
    loop.start();
    await relay.until(() => host.events.includes("release"));
    expect(presses).toEqual([]);
    expect(host.held()).toBe(0);
  });

  it("after a restart, asks the relay again for an accepted press with no claim, and runs nothing it refuses", async () => {
    const refused = fakeRelay({ lists: [[press("p1", "accepted")]], accept: () => [] });
    const first = hostWith(refused);
    first.loop.start();
    await refused.until(() => accepts(refused).length === 1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(first.presses).toEqual([]);

    const allowed = fakeRelay({ lists: [[press("p1", "accepted")]] });
    const second = hostWith(allowed);
    second.loop.start();
    await allowed.until(() => second.presses.length === 1);
    expect(accepts(allowed)).toHaveLength(1);
  });
});
