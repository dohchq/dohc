import { describe, expect, it } from "vitest";
import type { AutomationClaim, AutomationClaimSummary } from "@dohc/workspace-engine-client";
import type { EngineClient } from "@dohc/workspace-engine-client/daemon";
import { ServerClaimEngine, type LiveClaimLedger } from "./automationLiveClaims";

// The server's executor drains its own copy's claims, then the live host's,
// and runs a live claim only once the relay logged its change and the copy
// pulled it. Each claim goes back to the engine that served it.

const WORKSPACE = "workspace-trip";

const claimFields = (claimId: string, originSeq: number) => ({
  claimId,
  automationId: "collection:Tasks#stamp",
  trigger: { originId: "live-host", originSeq },
  recordId: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa",
  collectionPath: "Tasks",
  depth: 0,
  state: "running" as const,
  attempts: 1,
  run: 1,
  createdAtMs: originSeq,
  updatedAtMs: originSeq,
});
const claim = (claimId: string, originSeq: number) =>
  ({
    ...claimFields(claimId, originSeq),
    change: {
      kind: "changed",
      authorOriginId: "ana",
      actorKind: null,
      onBehalfOf: null,
      sharedAuthor: null,
      liveCursor: null,
      fields: [],
      fieldsOmitted: 0,
    },
  }) as unknown as AutomationClaim;
const summary = (claimId: string, createdAtMs: number) =>
  ({
    ...claimFields(claimId, createdAtMs),
    change: {
      kind: "changed",
      authorOriginId: "ana",
      actorKind: null,
      onBehalfOf: null,
      sharedAuthor: null,
      liveCursor: null,
    },
  }) as unknown as AutomationClaimSummary;

function fakeLedger(pending: AutomationClaim[]) {
  const calls: Array<[string, unknown]> = [];
  const unexpected = async () => {
    throw new Error("Unexpected live claim ledger operation");
  };
  const ledger: LiveClaimLedger = {
    incarnation: "host-1",
    engine: {
      claimNextAutomation: async () => pending.shift() ?? null,
      settleAutomationClaim: async (input) => {
        calls.push(["settle", input]);
        return summary(input.claimId, 1);
      },
      releaseAutomationClaim: async (input) => {
        calls.push(["release", input]);
        return summary(input.claimId, 1);
      },
      subscribeAutomation: unexpected,
      unsubscribeAutomation: unexpected,
      retryAutomationClaim: unexpected,
      listAutomationClaims: unexpected,
      listAutomationFailures: unexpected,
      getAutomationClaim: unexpected,
      pruneAutomationHistory: unexpected,
    },
  };
  return { ledger, calls };
}

function copyClient(answers: Record<string, (params: Record<string, unknown>) => unknown>) {
  return {
    sendRequest: async (request: {
      id: number;
      method: string;
      params: Record<string, unknown>;
    }) => {
      const answer = answers[request.method];
      if (!answer) throw new Error(`unexpected ${request.method}`);
      return { id: request.id, result: answer(request.params) };
    },
  } as unknown as EngineClient;
}

function engine(options: {
  live: ReturnType<typeof fakeLedger>;
  logged: Map<number, number>;
  head: { value: number };
}) {
  const durableClaims: Array<Record<string, unknown>> = [];
  const copy = copyClient({
    "automations.makeDurable": (params) => {
      durableClaims.push(params);
      return {};
    },
    "automations.claimNext": () => null,
  });
  const pulls: number[] = [];
  const adapter = new ServerClaimEngine([copy, "handle", { workspaceId: WORKSPACE }], {
    ledger: () => options.live.ledger,
    storage: {
      automationWorkspaceLogSeq: ({ originSeq }) => options.logged.get(originSeq) ?? null,
      automationWorkspaceLogHead: () => options.head.value,
      liveClaimLogSeq: () => null,
    },
    sync: async () => {
      pulls.push(options.head.value);
    },
    onFailuresChanged: () => {},
    onError: (_context, error) => {
      throw error;
    },
  });
  return { adapter, pulls, durableClaims };
}

describe("the server's claim engine", () => {
  it("syncs the copy that received writes for a live-host claim", async () => {
    const live = fakeLedger([claim("live-1", 1)]);
    const f = engine({ live, logged: new Map([[1, 1]]), head: { value: 1 } });
    await f.adapter.claimNextAutomation({ automationIdPrefix: "collection:" });
    await f.adapter.makeAutomationWritesDurable({ claimId: "live-1" });
    await f.adapter.makeAutomationWritesDurable({ claimId: "own-1" });
    expect(f.durableClaims).toEqual([{}, { claimId: "own-1" }]);
  });

  it("runs a live claim only once the relay logged its change and the copy pulled it, in order", async () => {
    const live = fakeLedger([claim("live-1", 11), claim("live-2", 12)]);
    const logged = new Map<number, number>();
    const head = { value: 40 };
    const { adapter, pulls } = engine({ live, logged, head });
    expect(
      await adapter.claimNextAutomation({ automationIdPrefix: "collection:" }),
      "the change has not reached the relay",
    ).toBeNull();
    expect(adapter.waiting()).toBe(true);
    expect(
      await adapter.claimNextAutomation({ automationIdPrefix: "collection:" }),
      "the next one waits behind it",
    ).toBeNull();
    logged.set(11, 41);
    head.value = 41;
    expect(
      (await adapter.claimNextAutomation({ automationIdPrefix: "collection:" }))?.claimId,
    ).toBe("live-1");
    expect(pulls, "the copy pulled through the change first").toEqual([41]);
    logged.set(12, 41);
    expect(
      (await adapter.claimNextAutomation({ automationIdPrefix: "collection:" }))?.claimId,
    ).toBe("live-2");
    expect(pulls, "a change the copy already pulled needs no second pull").toEqual([41]);
    expect(adapter.waiting()).toBe(false);
  });

  it("hands back a live claim the executor took and never answered, as when the copy's engine stopped", async () => {
    const live = fakeLedger([claim("live-1", 11), claim("live-2", 12)]);
    const { adapter } = engine({
      live,
      logged: new Map([
        [11, 1],
        [12, 1],
      ]),
      head: { value: 1 },
    });
    await adapter.claimNextAutomation({ automationIdPrefix: "collection:" });
    await adapter.claimNextAutomation({ automationIdPrefix: "collection:" });
    await adapter.settleAutomationClaim({ claimId: "live-2", state: "done" });
    await adapter.close();
    expect(live.calls.filter(([call]) => call === "release")).toEqual([
      ["release", { claimId: "live-1" }],
    ]);
  });
});
