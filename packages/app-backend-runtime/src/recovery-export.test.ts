import { transactions } from "./transaction.test-helper";
import { privateFolder } from "./private-folder.test-helper";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createDatasetJournal } from "./journal.ts";
import { prepareDatasetRecoveryExport } from "./recovery-export.ts";
import {
  cancelDatasetAttempt,
  createDatasetAttempts,
  reviewDatasetAttempts,
} from "./dataset-attempts.ts";
import { createRecoveryExportFixture, hash, id } from "./recovery-export.test-helper";

const { fixture, cleanup } = createRecoveryExportFixture(createDatasetJournal, transactions);
afterEach(cleanup);

it("counts the events entry only for a checkpoint with later changes", async () => {
  const f = await fixture();
  const input = {
    ...f,
    directory: await privateFolder(join(f.directory, "exports"))(),
    limits: { maxTotalBytes: 10 * 1024 * 1024, maxEntries: 5 },
  };
  const first = await prepareDatasetRecoveryExport(input);
  expect(first.manifest.entries).toHaveLength(5);
  await first.dispose();
  f.commit();
  await expect(prepareDatasetRecoveryExport(input)).rejects.toThrow(
    /6 recovery entries.*5 entries/,
  );
});

it("pins events while later writes continue and refuses revoked stream disclosure", async () => {
  const f = await fixture();
  const saved = f.commit();
  if (saved.kind !== "committed") throw Error();
  const prepared = await prepareDatasetRecoveryExport({
    ...f,
    directory: await privateFolder(join(f.directory, "exports"))(),
    limits: { maxTotalBytes: 10 * 1024 * 1024 },
  });
  f.commit(saved.event.cursor, "later");
  expect(prepared.manifest.cursor.revision).toBe(1);
  const iterator = prepared.stream();
  expect((await iterator.next()).done).toBe(false);
  f.revoke();
  await expect(iterator.next()).rejects.toThrow("revoked");
  await prepared.dispose();
});
it("does not label an export complete when a committed attachment is absent", async () => {
  const f = await fixture();
  f.journal.commitOperation({
    expected: f.cursor,
    proposalId: "attachment",
    operation: "create",
    callerKey: "owner",
    idempotencyKey: "attachment",
    payloadSha256: hash("attachment"),
    resultJson: "{}",
    changeset: new Uint8Array(),
    changesetSha256: hash(new Uint8Array()),
    attachedFileIds: ["receipt_file_0001"],
    authorize: f.authorize,
    accountAndAttach() {},
  });
  await expect(
    prepareDatasetRecoveryExport({
      ...f,
      directory: await privateFolder(join(f.directory, "exports"))(),
      limits: { maxTotalBytes: 10 * 1024 * 1024 },
    }),
  ).rejects.toThrow("files do not match its history");
  expect(await readdir(join(f.directory, "exports"))).toEqual([]);
});

it("rejects tombstone-only changes during export before fencing the source", async () => {
  const f = await fixture();
  const prepared = await prepareDatasetRecoveryExport({
    ...f,
    directory: await privateFolder(join(f.directory, "exports"))(),
    limits: { maxTotalBytes: 10 * 1024 * 1024 },
  });
  const stream = prepared.stream();
  try {
    expect(() => prepared.assertUnchanged()).not.toThrow();
    expect((await stream.next()).done).toBe(false);
    const attempts = createDatasetAttempts({ db: f.db, transaction: f.transaction, account() {} });
    const scope = {
      ...f.scope,
      appId: "form",
      principalKey: "friend",
      operationId: id(5),
      revisionSha256: f.revision.revisionSha256,
    };
    attempts.request(
      scope,
      { action: "save", idempotencyKey: "abandoned", input: { value: "private" } },
      f.authorize,
    );
    const reference = reviewDatasetAttempts(f.db, f.scope).entries[0]!.reference;
    f.transaction(() => cancelDatasetAttempt(f.db, f.scope, reference));
    for await (const _chunk of stream) {
      /* Complete the pinned archive before the transfer fence. */
    }
    expect(reviewDatasetAttempts(f.db, f.scope).entries).toEqual([]);
    expect(f.journal.head(f.scope, f.authorize).cursor).toEqual(prepared.manifest.cursor);
    expect(
      f.db.prepare("SELECT COUNT(*) AS count FROM dohc_dataset_cancelled_attempts").get()!.count,
    ).toBe(1);
    expect(() => {
      prepared.assertUnchanged();
      f.journal.fence({ expected: prepared.manifest.cursor, authorize: f.authorize });
    }).toThrow("changed while it was being exported");
    expect(f.journal.head(f.scope, f.authorize).active).toBe(true);
  } finally {
    await stream.return(undefined);
    await prepared.dispose();
  }
});
