import type { StoredRun } from "./automationRunStore";

export function storedRun(claimId: string, automationId: string): StoredRun {
  return {
    durableEffects: 0,
    version: 13,
    claimId,
    automationId,
    definitionHash: "0123456789abcdef",
    keySeed: "0123456789abcdef",
    startedAtMs: 1,
    finishedAtMs: 1,
    steps: [],
    applied: [],
    created: [],
    replans: [],
    undoRequests: [],
    undoCalls: [],
    undoCovers: [],
    readableFields: null,
    collections: [],
    rules: null,
    superseded: false,
    undo: null,
    undoKept: [],
    settled: false,
    outcome: { state: "done" },
  };
}
