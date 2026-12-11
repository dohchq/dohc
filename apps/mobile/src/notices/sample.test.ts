import { describe, expect, it } from "vitest";
import { sampleChatOps, sampleScope } from "../conversation/sample";
import { createSampleClient } from "../server/sample";
import type { WorkspaceList } from "../server/workspaceList";
import { readChats, readThread } from "../server/workspaceReads";
import { candidateOf, createNoticeTargets, noticeAction, targetKey } from "./noticeWrites";
import { createSampleNoticeStore } from "./sample";

// The sample build's Notices through the server's code: its store's rows, and the reads its server answers for Reply and
// Answer, as ServerNotices makes them.

const list: WorkspaceList = {
  status: "ready",
  workspaces: [
    {
      workspaceId: sampleScope.workspaceId,
      name: "Lisbon trip",
      canOpen: true,
      showOnPhone: true,
      role: "owner",
    },
  ],
  problem: null,
  pending: new Set(),
};
const signIn = { isCurrent: () => true };

/** Each row's first action, by its Notice's ID, once the reads its rows want have settled. */
async function actions(demo: string | null) {
  const client = createSampleClient(sampleScope.origin, sampleChatOps(demo));
  const records = createSampleNoticeStore(demo).state().notices;
  const targets = createNoticeTargets({
    signIn,
    read: (workspaceId, threadId, signal) => readThread(client, workspaceId, threadId, signal),
    readChats: (workspaceId, signal) => readChats(client, workspaceId, signal),
  });
  const wanted = records.flatMap((record) => candidateOf(record, list) ?? []);
  // Settled once each read failed, or showed its thread and, for an agent's question, whether it's a post's.
  const settled = new Promise<void>((resolve) => {
    const check = () => {
      const reads = targets.state();
      const done = wanted.every((target) => {
        const read = reads.get(targetKey(target));
        return (
          read?.kind === "failed" ||
          (read?.kind === "read" && (target.answer !== true || read.post !== undefined))
        );
      });
      if (done) resolve();
    };
    targets.subscribe(check);
    targets.want(wanted);
    check();
  });
  await settled;
  const reads = targets.state();
  targets.stop();
  return Object.fromEntries(
    records.map((record) => [record.noticeId, noticeAction(record, { list, signIn, reads }).kind]),
  );
}

describe("the sample's Notices", () => {
  it("open where the phone can, and the rest open on a computer", async () => {
    expect(await actions(null)).toEqual({
      n1: "open",
      n2: "open",
      n3: "elsewhere",
      n4: "elsewhere",
      n5: "open",
      n6: "open",
      n7: "open",
      n8: "open",
      n9: "open",
    });
  });

  it("offer Reply on the mention whose message the Porto thread shows", async () => {
    expect(await actions("notices-reply")).toMatchObject({ n10: "reply" });
  });

  it("offer Answer on Nova's open poll and question", async () => {
    expect(await actions("notices-answer")).toMatchObject({
      "n-answer-return": "answer",
      "n-answer-album": "answer",
    });
  });

  it("keep a mark, and give a dismissed row back on restore", async () => {
    const store = createSampleNoticeStore(null);
    let changes = 0;
    store.subscribe(() => (changes += 1));
    expect(await store.mark("n1", "dismissed")).toBe(true);
    expect(store.state().notices.map((row) => row.noticeId)).not.toContain("n1");
    await store.mark("n1", "restore");
    expect(store.state().notices[0]?.noticeId).toBe("n1");
    store.markAllRead();
    expect(store.state().notices.every((row) => row.readAtMs !== null)).toBe(true);
    expect(changes).toBe(3);
  });
});
