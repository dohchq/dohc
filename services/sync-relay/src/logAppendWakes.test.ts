import { afterEach, expect, it } from "vitest";
import { DiscussionActivityHub } from "./discussionActivity";
import { notifyLogAppends, observeLogAppends } from "./relayWriteChanges";
import type { StorageContext } from "./storage/context";
import { appendLogBatchInTransaction } from "./storage/log";
import { claimWorkspace, closeTestStorages, testHandler, testStorage } from "./testing";
import { holdLogReaders } from "./testing/logWakes";

afterEach(closeTestStorages);

const op = { originSeq: 0, opKind: "workspace.init", payloadJson: "{}", recordedAtMs: 1_000 };

async function twoWorkspaces(): Promise<StorageContext> {
  const storage = await testStorage();
  const h = testHandler(storage);
  await claimWorkspace(h, "owner", "workspace");
  await claimWorkspace(h, "owner", "other");
  return storage as unknown as StorageContext;
}

function append(storage: StorageContext, workspaceId: string, originId: string, count = 1) {
  appendLogBatchInTransaction(storage, {
    workspaceId,
    originId,
    ops: Array.from({ length: count }, (_, originSeq) => ({ ...op, originSeq })),
  });
}

it("hears each Workspace a committed write appended to once, from either write path, and none that rolled back", async () => {
  const storage = await twoWorkspaces();
  const heard: string[] = [];
  const stop = observeLogAppends(storage, (workspaceId) => heard.push(workspaceId));
  expect(() =>
    storage.tx(() => {
      append(storage, "workspace", "a");
      throw new Error("rolled back");
    }),
  ).toThrow("rolled back");
  // A rolled-back row is not delivered by the next commit.
  storage.tx(() => {});
  expect(heard).toEqual([]);

  storage.tx(() => append(storage, "workspace", "a", 3));
  expect(heard).toEqual(["workspace"]);
  storage.quietTx(() => {
    append(storage, "other", "b");
    append(storage, "workspace", "b");
  });
  expect(heard.sort()).toEqual(["other", "workspace", "workspace"]);
  stop();
});

it("keeps a replacement subscription when the previous cleanup runs twice", () => {
  const storage = {};
  const heard: string[] = [];
  const listen = (id: string) => heard.push(id);
  const stop = observeLogAppends(storage, listen);
  stop();
  const replacement = observeLogAppends(storage, listen);
  stop();
  notifyLogAppends(storage, ["first"]);

  // A second listener keeps the same group alive across the next replacement.
  const other = observeLogAppends(storage, () => {});
  replacement();
  const current = observeLogAppends(storage, listen);
  replacement();
  notifyLogAppends(storage, ["second"]);
  expect(heard).toEqual(["first", "second"]);
  current();
  other();
});

it("wakes every hub following the storage, only for the Workspace that grew, past a failing listener", async () => {
  const storage = await twoWorkspaces();
  const stop = observeLogAppends(storage, () => {
    throw new Error("listener failed");
  });
  const first = new DiscussionActivityHub(),
    second = new DiscussionActivityHub();
  first.followLog(storage);
  first.followLog(storage);
  second.followLog(storage);
  const firstReaders = holdLogReaders(first, "workspace");
  const secondReaders = holdLogReaders(second, "workspace");
  const otherReaders = holdLogReaders(first, "other");

  storage.appendLogBatch({ workspaceId: "workspace", originId: "a", ops: [op] });
  await firstReaders.expectAllAnswered();
  await secondReaders.expectAllAnswered();
  await otherReaders.expectNoneAnswered();
  stop();
});
