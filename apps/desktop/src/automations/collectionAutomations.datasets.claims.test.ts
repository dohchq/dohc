import { describe, expect, it } from "vitest";

import { type ReachRoster } from "@dohc/automation-executor/automation-reach";
import { createAutomationRunStore } from "@dohc/automation-executor/automation-run-store";
import { preparedAutomationStoreFolder } from "../testing/preparedLocalState";
import { datasetAutomationFixture } from "./collectionAutomationDatasetTestSupport";

const { AUTOMATION, PAID, STATUS, NOTES, LIST, CREATE, EDIT, REMOVE, closePaid, world } =
  datasetAutomationFixture();

describe("undoing the records a dataset automation added", () => {
  const addLog = closePaid(`      - add-record:
          Notes: Log
        operation: invoices.create
`);
  const ana = {
    grantId: "g-ana",
    recipientUserId: "u-ana",
    recipientEmail: "ana@dohc.test",
    files: { paths: ["Budget"], versionId: null, access: "edit" as const },
    chat: null,
  };
  const withAna: ReachRoster = { kind: "owner", ownerUserId: "user-owner", grants: [ana] };
  const trash = async () => {
    throw new Error("A dataset keeps no trash.");
  };
  const counts = {
    reverted: 0,
    removed: 0,
    deleted: 0,
    kept: 0,
    keptChanged: 0,
    gone: 0,
    changedSince: 0,
    missing: 0,
    irreversible: 0,
    actions: 0,
    actionsReversed: 0,
  };
  const logs = async (f: Awaited<ReturnType<typeof world>>) =>
    (await f.records()).filter((row) => row.values[NOTES] === "Log");
  const ask = (f: Awaited<ReturnType<typeof world>>, claimId: string) =>
    f.executor.undo({ automationId: AUTOMATION, claimId, deletes: null }, trash);
  const confirmed = async (f: Awaited<ReturnType<typeof world>>, claimId: string) => {
    const asked = await ask(f, claimId);
    return asked.status === "confirm"
      ? await f.executor.undo(
          {
            automationId: AUTOMATION,
            claimId,
            deletes: { token: asked.preview.token, chosen: [] },
          },
          trash,
        )
      : asked;
  };
  const shown = {
    deletes: 0,
    unchecked: 0,
    kept: 0,
    keptChanged: 0,
    gone: 0,
    reverts: 0,
    irreversible: 0,
    reverses: 0,
    actions: 0,
    choices: [],
    token: expect.any(String),
  };

  async function ranOnce(f: Awaited<ReturnType<typeof world>>) {
    await f.writeAutomations(addLog);
    await f.executor.open();
    const { id: invoice } = await f.create({ [STATUS]: "Open" });
    await f.edit(invoice, { [PAID]: true });
    await f.until(() => f.claims()[0]?.state === "done");
    return f.claims()[0]!.claimId;
  }

  it("keeps a record it added when an editor lost the delete before Undo, and refuses while it cannot check who can edit", async () => {
    const f = await world({ roster: withAna });
    f.grant("g-ana", "u-ana", [LIST, CREATE, EDIT, REMOVE]);
    const claimId = await ranOnce(f);
    expect((await f.executor.runs(AUTOMATION)).runs[0]!.writes).toEqual([
      expect.objectContaining({ kind: "dataset-created", deletes: [REMOVE] }),
    ]);
    f.setRoster({
      kind: "unknown",
      problem: { kind: "unchecked", next: "dohc checks again when the server answers." },
    });
    expect(await ask(f, claimId)).toEqual({
      status: "refused",
      reason:
        "dohc could not check who can edit Budget. dohc checks again when the server answers.",
    });
    f.setRoster(withAna);
    f.grant("g-ana", "u-ana", [LIST, CREATE, EDIT]);
    expect(await confirmed(f, claimId)).toEqual({ status: "undone", ...counts, kept: 1 });
    expect(await logs(f)).toHaveLength(1);
    await f.executor.dispose();
  });

  it("sends the saved delete again after dohc stops once it committed, and counts one already gone apart", async () => {
    const f = await world();
    const claimId = await ranOnce(f);
    const asked = await ask(f, claimId);
    if (asked.status !== "confirm") throw new Error("Undo should ask first.");
    f.crashAfterOwnerInvoke(REMOVE);
    await expect(
      f.executor.undo(
        { automationId: AUTOMATION, claimId, deletes: { token: asked.preview.token, chosen: [] } },
        trash,
      ),
    ).rejects.toThrow("dohc stopped.");
    expect(await logs(f)).toEqual([]);
    const store = createAutomationRunStore(preparedAutomationStoreFolder(f.root));
    const [saved] = (await store.runsOf(AUTOMATION, claimId)).runs;
    expect(saved).toMatchObject({
      undo: "started",
      undoCalls: [
        expect.objectContaining({ kind: "delete", operationId: REMOVE, expectedVersion: 1 }),
      ],
    });
    // The retry chooses nothing again: it sends the saved request, whose receipt replays.
    expect(
      await f.executor.undo({ automationId: AUTOMATION, claimId, deletes: null }, trash),
    ).toEqual({ status: "undone", ...counts, deleted: 1 });
    await f.executor.dispose();

    const g = await world();
    const other = await ranOnce(g);
    const [log] = await logs(g);
    await g.host.action({
      ...g.rules,
      operationId: REMOVE,
      input: { id: log!.id, expectedVersion: 1 },
      idempotencyKey: "owner-delete",
    });
    expect(await ask(g, other)).toEqual({ status: "confirm", preview: { ...shown, gone: 1 } });
    expect(await confirmed(g, other)).toEqual({ status: "undone", ...counts, gone: 1 });
    await g.executor.dispose();
  });
});
