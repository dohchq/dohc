import type { DatasetResult } from "@dohc/cli/dataset";
import { expect, it } from "vitest";
import { signalCollectionChange } from "../workspaces/collectionChangeSignals";
import { CliWaiters } from "./cliWaiters";
import { watchCollection } from "./collectionWatch";

const sha256 = "a".repeat(64);

/** A Collection whose History lists `revisions` and ends each page after `pageEnds` entries. */
function collection(revisions: number[], headRevision: number, pageEnds = 100) {
  const state = { revisions, headRevision };
  const watch = (args: { afterRevision?: number; timeoutMs?: number }) =>
    watchCollection(
      { action: "watch", workspaceId: "ws", datasetPath: "stock/dataset.json", ...args },
      async (request): Promise<DatasetResult> => {
        if (request.action !== "history") throw new Error(request.action);
        const { beforeRevision = Infinity, limit = 50 } = request;
        const older = state.revisions.filter((revision) => revision < beforeRevision).toReversed();
        const page = older.slice(0, Math.min(limit, pageEnds));
        return {
          kind: "history",
          datasetId: "stock",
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

it("refuses to wait for a revision the Collection has not reached", async () => {
  const { watch } = collection([1, 2], 2);
  await expect(watch({ afterRevision: 9 })).rejects.toThrow(
    "This Collection is at revision 2, before revision 9. Watch again without afterRevision.",
  );
});
