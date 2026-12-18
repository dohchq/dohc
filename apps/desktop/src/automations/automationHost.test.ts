import { describe, expect, it } from "vitest";
import type { RelayAutomationHost } from "@dohc/workspace-contracts/relay";
import {
  createAutomationHosts,
  HOST_FRESH_MS,
  hostOfAnswer,
  type HostAnswer,
  type HostRequest,
} from "./automationHost";

const ME = "install-me";
const OTHER = "install-other";

const host = (
  installId: string,
  generation: number,
  handoverFrom: string | null,
  releasedThroughMs: number | null,
): RelayAutomationHost => ({ installId, generation, handoverFrom, releasedThroughMs });

const GROUPS = { floorMs: 1, automations: [] };
const REACH = { version: 1, verdicts: [] };

const answer = (row: RelayAutomationHost | null): HostAnswer => ({
  status: 200,
  body: { ok: true, host: row, computers: [] },
});

function world(options: { stored?: unknown; synced?: boolean } = {}) {
  let clock = 0;
  let relay: RelayAutomationHost | null = null;
  let reachable = true;
  // The relay takes each request and never answers: only its signal ends it.
  let hung = false;
  let signedIn = true;
  let finish: number | null = 5_000;
  let finishes = 0;
  let whileFinishing: ((stillHandingOver: () => boolean) => void) | null = null;
  const requests: HostRequest[] = [];
  const started: Array<number | null> = [];
  const floors: Array<number | null> = [];
  const stored: Array<RelayAutomationHost | null> = [];
  let hostChanges = 0;
  const errors: unknown[] = [];
  const timers: Array<{ wake: () => void; delayMs: number; done: boolean }> = [];
  let releaseAnswer: ((request: HostRequest) => HostAnswer) | null = null;
  const hosts = createAutomationHosts({
    installId: () => ME,
    label: () => "Ice's laptop",
    synced: () => options.synced ?? true,
    send: async (_workspaceId, request, signal) => {
      if (!signedIn) return null;
      if (!reachable) throw new Error("offline");
      requests.push(request);
      if (hung) {
        return await new Promise<HostAnswer>((_resolve, reject) => {
          if (signal) signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      if (request.action === "check-in") {
        if (request.body.claim && relay === null) relay = host(ME, 1, null, null);
        return answer(relay);
      }
      if (releaseAnswer) return releaseAnswer(request);
      if (
        !relay ||
        relay.handoverFrom !== request.body.installId ||
        relay.generation !== request.body.generation
      ) {
        return { status: 409, body: { ok: false, code: "conflict" } };
      }
      relay = host(
        relay.installId,
        relay.generation + 1,
        null,
        Math.max(relay.releasedThroughMs ?? 0, request.body.releasedThroughMs),
      );
      return answer(relay);
    },
    stored: () => options.stored,
    store: (_workspaceId, row) => {
      stored.push(row);
    },
    startedHere: (_workspaceId, startAfterMs, floorMs) => {
      started.push(startAfterMs);
      floors.push(floorMs);
    },
    hostChanged: () => {
      hostChanges += 1;
    },
    finishHere: async (_workspaceId, stillHandingOver) => {
      finishes += 1;
      whileFinishing?.(stillHandingOver);
      return finish === null
        ? null
        : { throughMs: finish, groups: GROUPS, groupsWatched: 2, reach: REACH };
    },
    logError: (_workspaceId, error) => {
      errors.push(error);
    },
    monotonicMs: () => clock,
    setTimer: (wake, delayMs) => {
      const timer = { wake, delayMs, done: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (cleared) => {
      for (const timer of timers) if (timer === cleared) timer.done = true;
    },
  });
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const armed = () => timers.filter((timer) => !timer.done).map((timer) => timer.delayMs);
  return {
    hosts,
    requests,
    started,
    floors,
    stored,
    errors,
    settle,
    hostChanges: () => hostChanges,
    armed,
    fire: async () => {
      const pending = timers.filter((timer) => !timer.done);
      expect(pending).toHaveLength(1);
      pending[0]!.done = true;
      pending[0]!.wake();
      await settle();
    },
    advance: (ms: number) => {
      clock += ms;
    },
    setRelay: (row: RelayAutomationHost | null) => {
      relay = row;
    },
    relay: () => relay,
    setReachable: (value: boolean) => {
      reachable = value;
    },
    setHung: (value: boolean) => {
      hung = value;
    },
    setSignedIn: (value: boolean) => {
      signedIn = value;
    },
    setFinish: (value: number | null) => {
      finish = value;
    },
    whileFinishing: (run: (stillHandingOver: () => boolean) => void) => {
      whileFinishing = run;
    },
    finishes: () => finishes,
    setReleaseAnswer: (respond: ((request: HostRequest) => HostAnswer) | null) => {
      releaseAnswer = respond;
    },
  };
}

describe("automation hosts", () => {
  it("admits host work only while host, and hands over once admitted work ends", async () => {
    const w = world({ stored: host(ME, 2, null, null) });
    w.setRelay(host(ME, 2, null, null));
    w.hosts.open("ws");
    await w.settle();
    const release = w.hosts.hold("ws");
    expect(release).not.toBeNull();

    w.setRelay(host(OTHER, 3, ME, null));
    w.advance(HOST_FRESH_MS + 1);
    expect(await w.hosts.runsHere("ws")).toBe(false);
    expect(w.hosts.stillRuns("ws")).toBe(false);
    expect(w.hosts.hold("ws"), "no new work once the handover began").toBeNull();
    await w.settle();
    expect(
      w.requests.map((request) => request.action),
      "the release waits for the press",
    ).not.toContain("release");

    release!();
    await w.settle();
    expect(w.requests.map((request) => request.action)).toContain("release");
    expect(w.relay()).toEqual(host(OTHER, 4, null, 5_000));
  });

  it("admits nothing while a handover waits, and drops it when the owner chose this computer back", async () => {
    const w = world({ stored: host(ME, 2, null, null) });
    w.setRelay(host(ME, 2, null, null));
    w.hosts.open("ws");
    await w.settle();
    expect(w.hostChanges(), "the same host as the kept copy").toBe(0);
    const release = w.hosts.hold("ws");
    w.setRelay(host(OTHER, 3, ME, null));
    w.advance(HOST_FRESH_MS + 1);
    await w.hosts.runsHere("ws");
    expect(w.hostChanges(), "the handover began").toBe(1);

    w.setRelay(host(ME, 4, null, null));
    w.advance(HOST_FRESH_MS + 1);
    expect(await w.hosts.runsHere("ws"), "the host is this computer again").toBe(true);
    expect(w.hosts.stillRuns("ws"), "but the handover still waits").toBe(false);
    expect(w.hosts.hold("ws")).toBeNull();

    release!();
    await w.settle();
    expect(w.finishes(), "the superseded handover steps nothing").toBe(0);
    expect(w.requests.map((request) => request.action)).not.toContain("release");
    expect(w.hostChanges(), "chosen back, then the handover ended").toBe(3);
    expect(w.hosts.stillRuns("ws")).toBe(true);
    expect(w.hosts.hold("ws")).not.toBeNull();
  });

  it("ignores an answer older than the host it already acted on", async () => {
    const w = world({ stored: host(ME, 2, null, null) });
    w.setRelay(host(ME, 2, null, null));
    w.hosts.open("ws");
    await w.settle();
    w.hosts.learned("ws", host(OTHER, 4, null, 3_000));
    expect(w.hosts.stillRuns("ws")).toBe(false);
    expect(
      w.hosts.learned("ws", host(ME, 2, null, null)),
      "the host it holds, not the stale answer",
    ).toEqual(host(OTHER, 4, null, 3_000));
    expect(w.hosts.stillRuns("ws")).toBe(false);
    expect(w.hosts.learned("ws", null)).toEqual(host(OTHER, 4, null, 3_000));
    expect(w.hosts.stillRuns("ws")).toBe(false);
    expect(
      w.hosts.learned("closed-workspace", host(ME, 1, null, null)),
      "nothing held: the answer",
    ).toEqual(host(ME, 1, null, null));
    expect(w.started, "never started here again").toEqual([]);
    w.hosts.learned("ws", host(ME, 5, null, 4_000));
    expect(w.hosts.stillRuns("ws")).toBe(true);
  });
});

describe("host answers and labels", () => {
  it("takes only a well-formed host", () => {
    expect(hostOfAnswer({ status: 200, body: { ok: true, host: null } })).toBeNull();
    expect(hostOfAnswer(answer(host(ME, 1, null, 5))!)).toEqual(host(ME, 1, null, 5));
    expect(hostOfAnswer({ status: 409, body: { ok: true, host: null } })).toBeUndefined();
    expect(
      hostOfAnswer({
        status: 200,
        body: { ok: true, host: { ...host(ME, 1, null, null), extra: 1 } },
      }),
    ).toBeUndefined();
    expect(
      hostOfAnswer({ status: 200, body: { ok: true, host: host(" padded", 1, null, null) } }),
    ).toBeUndefined();
  });
});
