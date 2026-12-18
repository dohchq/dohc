import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { datasetPrincipalKey } from "@dohc/security-contract/dataset-artifacts";

import { type ReachRoster } from "@dohc/automation-executor/automation-reach";

import { datasetAutomationFixture } from "./collectionAutomationDatasetTestSupport";

const {
  OWNER,
  AUTOMATION,
  PAID,
  STATUS,
  LIST,
  STATUS_ONLY,
  definition,
  closePaid,
  AUTHORED_OPERATIONS,
  world,
} = datasetAutomationFixture();

describe("Collection automations on a dataset", () => {
  it("stops a run whose formula reads a field dohc did not read, instead of reading it as empty", async () => {
    const f = await world({ operations: AUTHORED_OPERATIONS });
    await f.writeAutomations(
      closePaid(
        '      - if: record.Status == "Open"\n        do:\n          - notify: Open\n            to: [user-owner]\n        otherwise:\n          - notify: Not open\n            to: [user-owner]\n',
      ),
    );
    await f.executor.open();
    const { id: invoice } = await f.create({ [PAID]: false, [STATUS]: "Open" });
    await f.edit(invoice, { [PAID]: true });
    await f.until(() => f.claims()[0]?.state === "failed");
    expect(f.claims()[0]?.error).toMatch(
      /The formula can read only this record's id, not Status\./,
    );
    expect(f.notices).toEqual([]);
  });

  it("holds a run when a field becomes readable only because an editor left, until a current editor allows it", async () => {
    const ana = {
      grantId: "g-ana",
      recipientUserId: "u-ana",
      recipientEmail: "ana@dohc.test",
      files: { paths: ["Budget"], versionId: null, access: "edit" as const },
      chat: null,
    };
    const withAna: ReachRoster = { kind: "owner", ownerUserId: "user-owner", grants: [ana] };
    const f = await world({ roster: withAna });
    // Ana may use the list and the status edit, which show every field but ID.
    const store = new DatabaseSync(join(f.root, ".dohc", "local", "datasets", "state.sqlite"));
    try {
      store.prepare("INSERT INTO dohc_dataset_data_grants VALUES(?,?,?,?,?)").run(
        "workspace",
        definition.datasetId,
        datasetPrincipalKey("workspace", "g-ana", "u-ana"),
        JSON.stringify({
          operationIds: [LIST, STATUS_ONLY],
          discover: true,
          revision: f.rules.revision,
          revisionSha256: f.rules.revisionSha256,
        }),
        "token",
      );
    } finally {
      store.close();
    }
    await f.executor.open();
    expect(await f.executor.automationsIn("Budget")).toMatchObject({
      automations: [{ cannotRun: null }],
    });
    // Ana stops editing: ID becomes readable under the same definition, so it waits.
    f.setRoster(OWNER);
    f.executor.rosterChanged();
    await f.until(() => f.executor.holds().length === 1);
    const [hold] = f.executor.holds();
    expect(hold).toMatchObject({ action: "find", stoppedFor: "ana@dohc.test" });
    const { id: invoice } = await f.create({});
    await f.edit(invoice, { [PAID]: true });
    await f.until(
      () =>
        f.claims()[0]?.state === "pending" &&
        f.host.automations.claims(AUTOMATION).claims[0]?.attempts === 0,
    );
    expect((await f.record(invoice))?.values[STATUS]).toBe("Open");
    expect(await f.executor.confirmReach(hold!)).toBe("confirmed");
    await f.until(async () => (await f.record(invoice))?.values[STATUS] === "Closed");
    await f.executor.dispose();
  });
});
