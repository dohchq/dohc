import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RelayAutomationPress } from "@dohc/workspace-contracts/relay";
import {
  createRelayedPressHost,
  type PressTransport,
  type RelayedPressHost,
  type RelayedPressHostOptions,
} from "./relayedPresses";

const hosts: RelayedPressHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.stop();
});

function channel<A>() {
  const queued: A[] = [];
  const waiters: Array<(value: A) => void> = [];
  return {
    send(value: A) {
      const resolve = waiters.shift();
      if (resolve) resolve(value);
      else queued.push(value);
    },
    next(): Promise<A> {
      if (queued.length > 0) return Promise.resolve(queued.shift()!);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

function hostWith(
  relay: Omit<PressTransport, "inspections" | "answerInspection"> &
    Partial<Pick<PressTransport, "inspections" | "answerInspection">>,
  overrides: Partial<RelayedPressHostOptions> = {},
) {
  const host = createRelayedPressHost({
    workspaceId: "ws-1",
    host: {
      runsHere: async () => true,
      stillRuns: () => true,
      generation: () => 7,
      hold: () => () => undefined,
    },
    transport: async () => ({
      inspections: () => [],
      answerInspection: async () => undefined,
      ...relay,
    }),
    heldClaim: async () => null,
    inspect: async (ids) => ids.map(() => ({ kind: "unchecked", reason: "not ready" })),
    press: async () => ({ pressed: { busy: true }, field: null }),
    notifyFailure: async () => undefined,
    onError: () => undefined,
    ...overrides,
  });
  hosts.push(host);
  return host;
}

const pendingPress: RelayAutomationPress = {
  hostPressId: "p1",
  definitionHash: "0123456789abcdef",
  state: "pending",
  automationId: "collection:Invoices#paid",
  collectionPath: "Invoices",
  recordId: "rec-12",
  pressedBy: "ana",
  createdAtMs: 1,
  confirmed: [],
};

describe("relay polling lifetime", () => {
  it("settles the next press while a previous settlement waits for retry", async () => {
    const delayed = channel<void>();
    const attempts: string[] = [];
    let polls = 0;
    const host = hostWith(
      {
        list: async () => [++polls === 1 ? pendingPress : { ...pendingPress, hostPressId: "p2" }],
        accept: async (_, ids) => ids,
        settle: async ({ hostPressId }) => {
          attempts.push(hostPressId);
          if (hostPressId === "p1") throw new Error("retry later");
        },
      },
      {
        delay: async (_, signal) => {
          delayed.send();
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        },
      },
    );
    host.start();
    await delayed.next();
    host.stop();
    expect(attempts).toEqual(["p1", "p1", "p2"]);
  });

  it("accepts no press when the host cannot obtain a hold", async () => {
    const polls = channel<(presses: RelayAutomationPress[]) => void>();
    const hold = vi.fn(() => null);
    const accept = vi.fn(async () => [pendingPress.hostPressId]);
    const host = hostWith(
      {
        list: () => new Promise<RelayAutomationPress[]>((resolve) => polls.send(resolve)),
        accept,
        settle: async () => undefined,
      },
      { host: { runsHere: async () => true, stillRuns: () => true, generation: () => 7, hold } },
    );
    host.start();
    const answer = await polls.next();
    answer([pendingPress]);
    await polls.next();
    host.stop();
    expect(hold).toHaveBeenCalledOnce();
    expect(accept).not.toHaveBeenCalled();
  });

  it("finishes acceptance and pressing under the hold after stop without taking the next press", async () => {
    const acceptStarted = channel<void>();
    const accepting = Promise.withResolvers<string[]>();
    const pressed = channel<void>();
    const released = channel<void>();
    let holds = 0;
    const accept = vi.fn(() => {
      acceptStarted.send();
      return accepting.promise;
    });
    const press = vi.fn(async () => {
      pressed.send();
      return { pressed: { busy: true } as const, field: "Paid" };
    });
    const settle = vi.fn(async () => undefined);
    const host = hostWith(
      {
        list: async () => [pendingPress, { ...pendingPress, hostPressId: "p2" }],
        accept,
        settle,
      },
      {
        host: {
          runsHere: async () => true,
          stillRuns: () => true,
          generation: () => 7,
          hold: () => {
            holds += 1;
            return () => {
              holds -= 1;
              released.send();
            };
          },
        },
        press,
      },
    );
    host.start();
    await acceptStarted.next();
    host.stop();
    expect(holds).toBe(1);
    accepting.resolve(["p1"]);
    await pressed.next();
    await released.next();
    await setImmediate();
    expect(holds).toBe(0);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(press).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith({ hostPressId: "p1", outcome: "busy", error: null });
  });
});
