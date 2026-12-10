import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  RelayAutomationPress,
  RelayButtonInspectionRequest,
} from "@dohc/workspace-contracts/relay";
import type { CollectionAutomationPress } from "@dohc/automation-executor/collection-automations";
import {
  createRelayedPressHost,
  type HeldClaim,
  type PressHostSeam,
  type RelayedPressFailure,
  type RelayedPressHost,
} from "@dohc/automation-executor/relayed-presses";
import { automationPressRelay, relayPressTransport } from "./relayedPresses";
import {
  AutomationRunWait,
  SHARED_BUTTON_UNCHECKED,
} from "@dohc/automation-executor/button-presser";

const WORKSPACE = "ws-1";
const HASH = "0123456789abcdef";

it("drops a late relayed press receipt after switching away", async () => {
  let finish!: (response: Response) => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const response = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const routes = automationPressRelay({
    baseUrl: "https://relay.test",
    token: "recipient-session",
    fetch: () => {
      started();
      return response;
    },
  });
  let current = true;
  const sync = vi.fn(async (_current: () => boolean) => {});
  const pressing = routes.press(
    "share",
    {
      pressId: "press",
      automationId: "finish",
      collectionPath: "Tasks",
      definitionHash: HASH,
      recordId: "task",
      confirmed: [],
    },
    { sync, isCurrent: () => current },
  );
  await ready;
  current = false;
  finish(
    Response.json({
      ok: true,
      pressId: "press",
      state: "settled",
      outcome: "failed",
      createdAtMs: 1,
    }),
  );
  await pressing;
  expect(sync).not.toHaveBeenCalled();
});

it("keeps malformed relay inspection and authority responses unchecked", async () => {
  const routes = automationPressRelay({
    baseUrl: "https://relay.test",
    token: "owner-session",
    fetch: async () => Response.json({ ok: true }),
  });
  expect(
    await routes.inspect("share", [
      { automationId: "collection:source#send", collectionPath: "Source", definitionHash: HASH },
    ]),
  ).toEqual([{ kind: "unchecked", reason: SHARED_BUTTON_UNCHECKED }]);
  await expect(routes.authority(WORKSPACE, "host", 1, "stored-press")).rejects.toBeInstanceOf(
    AutomationRunWait,
  );
});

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
  failSettles?: number;
  inspections?: RelayButtonInspectionRequest[];
}) {
  const lists = [...(options.lists ?? [])];
  const calls: Array<{ path: string; body: unknown }> = [];
  let failSettles = options.failSettles ?? 0;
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
        if (next) return ok({ presses: next, inspections: options.inspections ?? [] });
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
      if (url.pathname.endsWith("/settle")) {
        if (failSettles > 0) {
          failSettles -= 1;
          return new Response("{}", { status: 503 });
        }
        return ok({ state: "settled" });
      }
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

function fakeHost(options: { runs?: boolean; generation?: number } = {}) {
  let runs = options.runs ?? true;
  let notify = () => undefined as void;
  let holds = 0;
  const events: string[] = [];
  const seam: PressHostSeam = {
    runsHere: async () => runs,
    stillRuns: () => runs,
    generation: () => (runs ? (options.generation ?? 1) : null),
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

function hostWith(
  relay: ReturnType<typeof fakeRelay>,
  host = fakeHost(),
  options: {
    press?: (
      input: PressInput,
      watch: (claimId: string) => void,
    ) => Promise<CollectionAutomationPress>;
    heldClaim?: (press: RelayAutomationPress) => Promise<HeldClaim>;
  } = {},
) {
  const failures: RelayedPressFailure[] = [];
  const presses: PressInput[] = [];
  const loop = createRelayedPressHost({
    workspaceId: WORKSPACE,
    host: host.seam,
    transport: async () => relayPressTransport(relay.connection, WORKSPACE, "laptop"),
    heldClaim: options.heldClaim ?? (async () => null),
    press: async (input, watch) => {
      presses.push(input);
      host.events.push("press");
      const pressed = await (
        options.press ??
        (async (_input, register) => {
          register(`claim-${input.pressId}`);
          return { busy: false, claimId: `claim-${input.pressId}`, settled: null };
        })
      )(input, watch);
      relay.changed();
      return { pressed, field: "Mark paid" };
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
    const host = fakeHost({ generation: 7 });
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

  it("after a restart, follows a press whose claim the engine holds without asking the relay again", async () => {
    const relay = fakeRelay({ lists: [[press("p1", "accepted")]] });
    const { loop, presses } = hostWith(relay, fakeHost(), {
      heldClaim: async () => ({ claimId: "claim-held", settled: null }),
    });
    loop.start();
    await relay.until(
      () => relay.calls.filter((call) => call.path.endsWith("/automation-presses")).length === 2,
    );
    expect(presses).toEqual([]);
    expect(accepts(relay)).toEqual([]);
    loop.runSettled({ claimId: "claim-held", outcome: "done", error: null });
    await relay.until(() => settles(relay).length === 1);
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
