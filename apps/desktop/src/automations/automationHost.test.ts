import { describe, expect, it } from "vitest";
import type { RelayAutomationHost } from "@dohc/workspace-contracts/relay";
import {
  createAutomationHosts,
  HOST_FRESH_MS,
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

function world(options: { stored?: unknown }) {
  let clock = 0;
  let relay: RelayAutomationHost | null = null;
  const requests: HostRequest[] = [];
  const started: Array<number | null> = [];
  const hosts = createAutomationHosts({
    installId: () => ME,
    label: () => "Ice's laptop",
    synced: () => true,
    send: async (_workspaceId, request) => {
      requests.push(request);
      if (request.action === "check-in") return answer(relay);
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
    store: () => undefined,
    startedHere: (_workspaceId, startAfterMs) => {
      started.push(startAfterMs);
    },
    hostChanged: () => undefined,
    finishHere: async () => ({
      throughMs: 5_000,
      groups: GROUPS,
      groupsWatched: 2,
      reach: REACH,
    }),
    logError: () => undefined,
    monotonicMs: () => clock,
    setTimer: () => ({}),
    clearTimer: () => undefined,
  });
  return {
    hosts,
    requests,
    started,
    settle: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
    advance: (ms: number) => {
      clock += ms;
    },
    setRelay: (row: RelayAutomationHost | null) => {
      relay = row;
    },
    relay: () => relay,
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
