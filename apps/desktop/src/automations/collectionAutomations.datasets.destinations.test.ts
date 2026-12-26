import { expect, it } from "vitest";
import { SHARED_BUTTON_DENIED } from "@dohc/automation-executor/button-presser";
import { datasetAutomationFixture } from "./collectionAutomationDatasetTestSupport";

const {
  id,
  BUDGET,
  LIST,
  CREATE,
  STATUS_ONLY,
  ACTION_DESCRIPTOR,
  ACTION_OPERATIONS,
  sharedButtonWorld,
} = datasetAutomationFixture();

it("checks document buttons against the caller's destination grant and refuses an unconfirmed action before claiming", async () => {
  const f = await sharedButtonWorld(
    "      - invoke: invoices.settle\n        collection: Budget\n        input: {id: destination}",
    { descriptor: ACTION_DESCRIPTOR, operations: ACTION_OPERATIONS },
  );
  // Missing confirmation must win even when the source record is gone.
  f.documents.delete(f.input.recordId);
  const input = {
    collectionPath: "Log",
    field: "Send",
    recordId: "source",
    confirmed: [],
    pressId: id(206),
    pressedBy: "user-owner",
    by: { kind: "human" as const },
  };
  const describe = async (datasetId: string) => f.host.describe(datasetId);
  expect(await f.executor.buttons("Log", ["Send"])).toMatchObject([
    { state: { kind: "disabled" } },
  ]);
  expect(
    await f.executor.buttons("Log", ["Send"], async (id) => ({
      ...(await describe(id)),
      operations: [],
    })),
  ).toMatchObject([{ state: { kind: "disabled" } }]);
  expect(await f.executor.buttons("Log", ["Send"], describe)).toMatchObject([
    { state: { kind: "ready", irreversible: [{ name: `${BUDGET}/invoices.settle` }] } },
  ]);
  await expect(
    f.executor.press(
      input,
      () => undefined,
      async () => undefined,
      describe,
    ),
  ).rejects.toThrow("changed after it was pressed");
  await expect(f.executor.pressRelayed(f.input, () => undefined)).rejects.toThrow(
    SHARED_BUTTON_DENIED,
  );
  expect(f.engineClaims).toEqual([]);
  await f.executor.dispose();
});

it("checks the named presser for Find before claiming", async () => {
  const steps =
    "      - find: 'true'\n        collection: Budget\n        operation: invoices.list\n        as: matches";
  const f = await sharedButtonWorld(steps);
  const { input } = f;
  f.grant("g-recipient", "user-recipient", [LIST, CREATE, STATUS_ONLY]);
  f.executor.datasetsChanged();
  await f.executor.idle();
  const inspection = await f.executor.inspectRelayed(input.pressId);
  expect(inspection.kind).toBe("ready");
  const result = await f.executor.pressRelayed(input, () => undefined);
  if (result.pressed.busy) throw Error("Expected a claim");
  const claimId = result.pressed.claimId;
  await f.until(() => f.engineClaims.find((claim) => claim.claimId === claimId)?.state === "done");
  f.grant("g-recipient", "user-recipient", []);
  f.executor.datasetsChanged();
  await f.executor.idle();
  await expect(f.executor.pressRelayed(input, () => undefined)).rejects.toThrow(
    SHARED_BUTTON_DENIED,
  );
  expect(f.engineClaims).toHaveLength(1);
  await f.executor.dispose();
});
