import type { DatasetResult } from "@dohc/cli/dataset";
import { expect, it, vi } from "vitest";
import { signalCollectionChange } from "../workspaces/collectionChangeSignals";
import { CliWaiters } from "./cliWaiters";
import { watchCollection } from "./collectionWatch";

const sha256 = "a".repeat(64);

/** A Collection whose History lists `revisions` and ends each page before their sizes pass `room`. */
function collection(
  revisions: number[],
  headRevision: number,
  room = 100,
  size: (revision: number) => number = () => 1,
) {
  const state = { revisions, headRevision, datasetId: "stock", looks: 0, readMs: 0 };
  const watch = (args: { afterRevision?: number; timeoutMs?: number }) =>
    watchCollection(
      { action: "watch", workspaceId: "ws", datasetPath: "stock/dataset.json", ...args },
      async (request): Promise<DatasetResult> => {
        if (request.action !== "history") throw new Error(request.action);
        if (request.expectedDatasetId && request.expectedDatasetId !== state.datasetId)
          throw new Error("Another Collection is there.");
        state.looks += 1;
        if (state.readMs) await new Promise((resolve) => setTimeout(resolve, state.readMs));
        const { beforeRevision = Infinity, limit = 50 } = request;
        const older = state.revisions.filter((revision) => revision < beforeRevision).toReversed();
        let used = 0;
        const fits = older.findIndex((revision) => (used += size(revision)) > room);
        const page = older.slice(0, Math.min(limit, fits < 0 ? limit : fits));
        return {
          kind: "history",
          datasetId: state.datasetId,
          headRevision: state.headRevision,
          entries: page.map((revision) => ({
            revision,
            operation: `change-${revision}`,
            callerReference: null,
            recordedAtMs: revision,
            approvedRevisionHash: sha256,
            changesetBytes: 1,
            attachmentCount: 0,
            tableIds: ["items"],
            actor: { kind: "agent", agentId: "scout" },
          })),
          nextBeforeRevision: older.length > page.length ? page.at(-1)! : null,
        };
      },
      new CliWaiters("Collection"),
    );
  return { state, watch };
}

const revisionsOf = ({ changes }: { changes: { revision: number }[] }) =>
  changes.map(({ revision }) => revision);

it("waits for the next change, not for one already saved or in another Collection", async () => {
  const { state, watch } = collection([1, 2, 3], 3);
  const waiting = watch({});
  await expect(watch({ timeoutMs: 0 })).resolves.toMatchObject({ changes: [], afterRevision: 3 });
  signalCollectionChange("ws", "another");
  state.revisions = [1, 2, 3, 4];
  state.headRevision = 4;
  signalCollectionChange("ws", "stock");
  await expect(waiting).resolves.toEqual({
    kind: "changes",
    datasetId: "stock",
    changes: [
      {
        revision: 4,
        operation: "change-4",
        recordedAtMs: 4,
        tableIds: ["items"],
        actor: { kind: "agent", agentId: "scout" },
      },
    ],
    afterRevision: 4,
  });
});

it("catches up oldest first without skipping a change", async () => {
  // Pages end early, and no entry says why revisions 3 to 120 passed.
  const revisions = [1, 2, ...Array.from({ length: 60 }, (_, index) => 121 + index)];
  const { watch } = collection(revisions, 182, 7);
  const seen: number[] = [];
  let afterRevision = 1;
  for (;;) {
    const batch = await watch({ afterRevision, timeoutMs: 0 });
    if (batch.changes.length === 0) break;
    seen.push(...revisionsOf(batch));
    ({ afterRevision } = batch);
  }
  expect(seen).toEqual(revisions.slice(1));
  expect(afterRevision).toBe(182);
});

it("answers fewer changes when they are large, so one look stays short", async () => {
  const revisions = Array.from({ length: 50 }, (_, index) => index + 1);
  const { state, watch } = collection(revisions, 50, 5);
  const batch = await watch({ afterRevision: 0, timeoutMs: 0 });
  expect(revisionsOf(batch)).toEqual([1, 2, 3, 4, 5]);
  expect(batch.afterRevision).toBe(5);
  expect(state.looks).toBe(4);

  // Small changes after large ones say little about what fits.
  const mixed = collection(revisions, 50, 64, (revision) => (revision <= 10 ? 12 : 1));
  const first = await mixed.watch({ afterRevision: 0, timeoutMs: 0 });
  expect(revisionsOf(first)).toEqual([1]);
  expect(mixed.state.looks).toBe(5);

  // A server may take almost 15 s for each read, and the CLI waits 90 s in all.
  vi.useFakeTimers();
  try {
    mixed.state.readMs = 14_900;
    const slow = mixed.watch({ afterRevision: 0 });
    await vi.advanceTimersByTimeAsync(80_000);
    expect(revisionsOf(await slow)).toEqual([1]);
  } finally {
    vi.useRealTimers();
  }
});

it("refuses to wait for a revision the Collection has not reached", async () => {
  const { state, watch } = collection([1, 2], 2);
  await expect(watch({ afterRevision: 9 })).rejects.toThrow(
    "This Collection is at revision 2, before revision 9. Watch again without afterRevision.",
  );
  expect(state.looks).toBe(1);
});

it("looks once more when its time runs out, since some changes send no signal", async () => {
  vi.useFakeTimers();
  try {
    const { state, watch } = collection([1], 1);
    const waiting = watch({});
    await vi.waitUntil(() => state.looks === 2);
    state.revisions = [1, 2];
    state.headRevision = 2;
    await vi.advanceTimersByTimeAsync(25_000);
    expect(revisionsOf(await waiting)).toEqual([2]);

    // Another Collection's changes are not this one's.
    const moved = watch({});
    const refused = expect(moved).rejects.toThrow("Another Collection is there.");
    await vi.waitUntil(() => state.looks === 6);
    state.datasetId = "another";
    state.headRevision = 3;
    await vi.advanceTimersByTimeAsync(25_000);
    await refused;
  } finally {
    vi.useRealTimers();
  }
});
