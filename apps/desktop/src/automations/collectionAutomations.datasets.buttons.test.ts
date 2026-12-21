import { describe, expect, it } from "vitest";

import { SHARED_BUTTON_DENIED } from "@dohc/automation-executor/button-presser";
import { datasetAutomationFixture } from "./collectionAutomationDatasetTestSupport";

const {
  BUDGET,
  STATUS,
  LIST,
  CREATE,
  STATUS_ONLY,
  definition,
  SETTLE,
  ACTION_DESCRIPTOR,
  ACTION_OPERATIONS,
  sharedButtonWorld,
  world,
} = datasetAutomationFixture();

describe("named shared document Buttons on the desktop host", () => {
  it("keeps the granted operation and skips the owner's agent on a relayed press", async () => {
    const f = await sharedButtonWorld(
      "      - wake-agent: Check\n        person: user-owner\n      - set: {Status: Done}",
      {
        roster: {
          kind: "owner",
          ownerUserId: "user-owner",
          grants: [
            {
              grantId: "g-recipient",
              recipientUserId: "user-recipient",
              recipientEmail: null,
              files: { paths: ["Log"], versionId: null, access: "edit" },
              chat: null,
            },
          ],
        },
      },
    );
    const inspection = await f.executor.inspectRelayed(f.input.pressId);
    expect(f.errors).toEqual([]);
    expect(inspection).toMatchObject({ kind: "ready" });
    await f.executor.pressRelayed(f.input, () => undefined);
    await f.until(
      () => f.engineClaims[0]?.state === "done" || f.engineClaims[0]?.state === "failed",
    );
    expect(f.engineClaims[0]).toMatchObject({ state: "done" });
    expect(f.documents.get("source")?.status).toBe("Done");
    expect(f.messages).toEqual([]);
    expect((await f.executor.runs(f.input.automationId)).runs[0]?.writes).toContainEqual({
      kind: "wake-skipped",
    });
    await f.executor.dispose();
  });
  it("requires the implicit read and refuses a forged identity", async () => {
    const f = await sharedButtonWorld(
      "      - add-record: {Status: Open}\n        collection: Budget\n        operation: invoices.create\n        as: added\n      - set: {Status: Done}\n        records: added\n        operation: invoices.status",
    );
    f.grant("g-recipient", "user-recipient", [CREATE, STATUS_ONLY]);
    expect(await f.executor.inspectRelayed(f.input.pressId)).toEqual({
      kind: "denied",
      reason: SHARED_BUTTON_DENIED,
    });
    f.grant("g-recipient", "user-recipient", [CREATE, STATUS_ONLY, LIST]);
    expect((await f.executor.inspectRelayed(f.input.pressId)).kind).toBe("ready");
    await expect(
      f.executor.pressRelayed({ ...f.input, pressedBy: "user-owner" }, () => undefined),
    ).rejects.toThrow(SHARED_BUTTON_DENIED);
    const result = await f.executor.pressRelayed(f.input, () => undefined);
    if (result.pressed.busy) throw Error("Expected a claim");
    await f.until(() => f.engineClaims[0]?.state === "done");
    expect((await f.records()).map((row) => row.values[STATUS])).toEqual(["Done"]);
    await f.executor.dispose();
  });

  it("refuses owner-only actions and gives hidden and missing targets the same refusal", async () => {
    const hidden = await sharedButtonWorld(
      "      - invoke: invoices.settle\n        collection: Budget\n        input: {id: private}",
      { descriptor: ACTION_DESCRIPTOR, operations: ACTION_OPERATIONS },
    );
    hidden.grant("g-recipient", "user-recipient", [SETTLE]);
    const denied = await hidden.executor.inspectRelayed(hidden.input.pressId);
    const missing = await sharedButtonWorld(
      "      - invoke: invoices.settle\n        collection: Missing\n        input: {id: private}",
    );
    expect(await missing.executor.inspectRelayed(missing.input.pressId)).toEqual(denied);
    expect(denied).toEqual({ kind: "denied", reason: SHARED_BUTTON_DENIED });
    await hidden.executor.dispose();
    await missing.executor.dispose();
  });
});

describe("pressing a button on a dataset record", () => {
  const PRESSER = "user-ana";
  const BUTTON_AUTOMATION = `collection:${BUDGET}#mark-paid`;
  const markPaid = (
    step = '      - set:\n          Status: \'="Paid by " + person.name + " with " + trigger.field\'\n        operation: invoices.status\n',
    button = "Mark paid",
  ) => `  - id: mark-paid
    name: Mark paid
    when:
      button: ${button}
    do:
${step}`;
  const pressId = (number: number) => `4f2d3c1a-9b8e-4c7d-a6f5-${String(number).padStart(12, "0")}`;
  const owner = (f: Awaited<ReturnType<typeof world>>) => f.host.describe(definition.datasetId);
  const press = (
    f: Awaited<ReturnType<typeof world>>,
    input: {
      recordId: string;
      pressId: string;
      pressedBy?: string;
      field?: string;
      confirmed?: string[];
    },
    description = owner(f),
  ) =>
    f.executor.pressDataset(
      {
        datasetId: definition.datasetId,
        table: "Invoices",
        field: "Mark paid",
        pressedBy: PRESSER,
        by: { kind: "human" },
        confirmed: [],
        ...input,
        recordId: JSON.stringify(input.recordId),
      },
      async () => description,
      () => undefined,
    );

  const settle =
    "      - invoke: invoices.settle\n        input:\n          id: '=record.id'\n          note: pressed\n";
  it("runs a button's action once when dohc stops after the action committed and before the run recorded it", async () => {
    let started: () => void = () => undefined,
      release: () => void = () => undefined;
    const committed = new Promise<void>((resolve) => {
      started = resolve;
    });
    const f = await world({
      descriptor: ACTION_DESCRIPTOR,
      operations: ACTION_OPERATIONS,
      afterInvoke: async () => {
        started();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        throw new Error("The workspace closed.");
      },
    });
    await f.writeAutomations(markPaid(settle));
    await f.executor.open();
    const { id: invoice } = await f.create({ [STATUS]: "Open" });
    const pressed = await press(f, {
      recordId: invoice,
      pressId: pressId(22),
      confirmed: ["invoices.settle"],
    });
    if (pressed.busy) throw new Error("The press ran.");
    await committed;
    const disposed = f.executor.dispose();
    release();
    await disposed;
    expect(f.host.automations.claims(BUTTON_AUTOMATION).claims).toMatchObject([
      { state: "pending" },
    ]);
    // The next executor sends the saved request under the same key: the host answers from its receipt.
    f.makeExecutor();
    await f.executor.open();
    await f.until(() => f.host.automations.claims(BUTTON_AUTOMATION).claims[0]?.state === "done");
    const settles = f.host
      .history({ datasetId: definition.datasetId })
      .entries.filter((entry) => entry.operation === "invoices.settle");
    expect(settles).toHaveLength(1);
    expect((await f.record(invoice))?.values[STATUS]).toBe(
      `Settled by ${BUTTON_AUTOMATION}: pressed`,
    );
    await f.executor.dispose();
  });
});
