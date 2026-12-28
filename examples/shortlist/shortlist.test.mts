// Run from a dohc checkout with the app backend runtime built. See README.md.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type TestContext } from "vitest";
import { compare, type Reply } from "./host/results";
import { createDatasetHost } from "../../packages/app-backend-runtime/dist/dataset-host.mjs";
import { createDatasetJournal } from "../../packages/app-backend-runtime/dist/journal.mjs";
import { createDatasetSupervisor } from "../../packages/app-backend-runtime/dist/supervisor.mjs";
import { compileDatasetOperations } from "../../packages/app-backend-runtime/dist/dataset-compiler.mjs";
import {
  parseDatasetDefinition,
  parseAppDatasetReference,
  resolveAppDatasetReferenceBinding,
} from "../../packages/security-contract/src/dataset.ts";
import {
  describeDatasetRevision,
  operationSourceToApprove,
} from "../../packages/security-contract/src/datasetArtifacts.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const descriptorPath = "shortlist/list/dataset.json";
const definition = parseDatasetDefinition(JSON.parse(read("list/dataset.json")), {
  descriptorPath,
});
const schemaSql = read("list/schema.sql");
const operationSource = operationSourceToApprove(
  { definition, schemaSql, operationSource: read("list/operations.js") },
  null,
);
const revision = describeDatasetRevision({ definition, schemaSql, operationSource, revision: 1 });
const scope = { workspaceId: "home", datasetId: definition.datasetId };

async function shortlist(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "dohc-shortlist-"));
  const db = new DatabaseSync(":memory:");
  const transaction = <T,>(work: () => T) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const journal = createDatasetJournal({ db, transaction });
  const supervisor = await createDatasetSupervisor({
    journal,
    directory: async () => directory,
    maintenanceStorage: { authorize() {}, account() {} },
  });
  t.onTestFinished(async () => {
    await supervisor.close();
    db.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const host = createDatasetHost({
    db,
    transaction,
    journal,
    supervisor,
    compileOperations: compileDatasetOperations,
    operationResources: () => ({ files: [], accountAndAttach() {} }),
    resolveAuthority(principalKey: string, request: { access: { appId?: string } }) {
      const caller =
        principalKey === "owner"
          ? { kind: "owner", userId: principalKey }
          : { kind: "link", principalId: principalKey, grantId: "invite" };
      return { principalKey, caller, appId: request.access.appId };
    },
  });
  await host.activate("owner", {
    workspaceId: scope.workspaceId,
    revision,
    schemaSql,
    operationSource,
  });
  for (const appId of ["host", "guest"]) {
    const manifest = JSON.parse(read(appId + "/app.publish.json"));
    assert.equal(manifest.dataset.datasetPath, descriptorPath);
    const binding = resolveAppDatasetReferenceBinding(
      parseAppDatasetReference(manifest.dataset),
      scope.datasetId,
      revision,
    );
    host.setBinding("owner", { ...scope, appId, binding });
  }
  return (
    principal: string,
    appId: string,
    operation: string,
    input: object = {},
    idempotencyKey: string = randomUUID(),
  ) =>
    host.invoke(principal, {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: definition.operations.find((op) => op.name === operation)!.operationId,
      input,
      idempotencyKey,
      access: { kind: "app", appId },
    });
}

test("a favorite needs everyone's consent and a tie stays a tie", () => {
  const options = ["A", "B", "C"].map((title) => ({ title, detail: "", included: true }));
  const votes: Reply[] = [
    { name: "Kai", ratings: ["love", "love", "yes"], note: "" },
    { name: "Hana", ratings: ["no", "yes", "love"], note: "" },
    { name: "Mika", ratings: ["love", "yes", "yes"], note: "" },
  ];
  const result = compare(options, votes);
  expect(result.favorites.map((o) => o.title)).toEqual(["B", "C"]);
  expect(result.ranked.at(-1)?.no).toEqual(["Hana"]);
  expect(
    compare(options, [...votes, { name: "Bea", ratings: ["yes", "no", "no"], note: "" }]).possible,
  ).toEqual([]);
});

test("the guest folder stands alone and binds just two actions", () => {
  const manifest = JSON.parse(read("guest/app.publish.json"));
  assert.deepEqual(manifest.dataset.operations, ["ballot", "respond"]);
  assert.deepEqual(manifest.inputs, ["index.tsx", "Rain.tsx", "ballot.css"]);
  const files = readdirSync(new URL("guest/", import.meta.url)).sort();
  assert.deepEqual(files, ["app.publish.json", "dohc.json", ...manifest.inputs].sort());
  for (const path of files)
    assert.doesNotMatch(read("guest/" + path), /openBallot|saveDraft|follow_up|Kyoto|\.\.\//i);
});

test("a link can only vote on the released subset. Close, decide and retire are atomic", async (t) => {
  const call = await shortlist(t);
  const guest = async () => (await call("a", "guest", "ballot")).result;
  const plan = async () => (await call("owner", "host", "plan")).result;
  const act = async (op: string, values = {}) => {
    const { id, version } = await plan();
    return call("owner", "host", op, { id, version, ...values });
  };
  for (const { name, access } of definition.operations) {
    if (access !== "link") {
      for (const principal of ["owner", "a"])
        await assert.rejects(call(principal, "guest", name), { code: "not_authorized" });
      await assert.rejects(call("a", "host", name), { code: "not_authorized" });
    }
  }
  const draft = await plan();
  draft.options[1].included = false;
  draft.followUp = "private reminder";
  await act("saveDraft", draft);
  assert.deepEqual(await guest(), { stage: "Waiting" });
  await expect(act("openBallot", draft)).rejects.toMatchObject({ refusal: { code: "stale" } });
  await act("openBallot", await plan());
  const { key, ...publicView } = await guest();
  assert.deepEqual(publicView, {
    stage: "Open",
    title: draft.title,
    intro: draft.intro,
    options: [draft.options[0], draft.options[2]].map(({ title, detail }) => ({ title, detail })),
  });
  const open = await plan();
  const response = {
    key,
    name: "Mika",
    ratings: ["love", "no"],
    note: "Need to be back at four",
    receipt: null,
  };
  const send = (values = {}, idempotencyKey?: string) =>
    call("a", "guest", "respond", { ...response, ...values }, idempotencyKey);
  for (const bad of [
    { name: "  " },
    { ratings: ["yes"] },
    { ratings: ["love", "never"] },
    { caller: "owner" },
    { receipt: "a".repeat(64) },
  ])
    await expect(send(bad)).rejects.toMatchObject({ refusal: { code: "invalid_input" } });
  const first = await send({}, "reply-a");
  assert.equal((await send({}, "reply-a")).replayed, true);
  await send({ receipt: first.result.receipt, ratings: ["yes", "no"] });
  assert.deepEqual((await plan()).replies, [
    { name: response.name, note: response.note, ratings: ["yes", "no"] },
  ]);
  assert.deepEqual(await guest(), { key, ...publicView });
  await expect(act("closeBallot", open)).rejects.toMatchObject({ refusal: { code: "stale" } });
  await act("myVote", { ratings: ["love", "love"] });
  await act("closeBallot");
  assert.deepEqual(await guest(), { stage: "Closed" });
  await expect(send()).rejects.toMatchObject({ refusal: { code: "not_open" } });
  for (const choice of [draft.options[1].title, draft.options[2].title])
    await expect(act("choose", { choice, message: "" })).rejects.toMatchObject({
      refusal: { code: "invalid_input" },
    });
  const decision = { choice: draft.options[0].title, message: "At the gate, 2 pm" };
  await act("choose", decision);
  assert.deepEqual(await guest(), { stage: "Decided", title: draft.title, ...decision });
  await act("newDraft", { copy: true });
  assert.deepEqual(await guest(), { stage: "Waiting" });
  await act("openBallot", await plan());
  await expect(send()).rejects.toMatchObject({ refusal: { code: "not_open" } });
  await expect(
    send({ key: (await guest()).key, receipt: first.result.receipt }),
  ).rejects.toMatchObject({ refusal: { code: "invalid_input" } });
  assert.deepEqual((await plan()).replies, []);
}, 30000);
