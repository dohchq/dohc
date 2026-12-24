import { afterEach, describe, expect, it } from "vitest";
import {
  createAccountFeedWaits,
  currentAccountFeedCursor,
  readAccountFeed,
  type AccountFeedAnswer,
} from "./accountFeed";
import { DiscussionActivityHub } from "./discussionActivity";
import type { AccountFeedLogRow } from "./storage/accountFeed";
import {
  appendLog,
  claimWorkspace,
  closeTestStorages,
  moment,
  resetOpSeq,
  sha256,
  testHandler,
  testStorage,
  type MomentOptions,
} from "./testing";

afterEach(closeTestStorages);

type JournalRow = { journalCursor: number; objectId: string; path: string };

function backlog(log: AccountFeedLogRow[], journal: JournalRow[]) {
  const largest: number[] = [];
  const page = <Row>(
    rows: Row[],
    position: (row: Row) => number,
    input: { after: number; through: number; limit: number },
  ) => {
    const part = rows
      .filter((row) => position(row) > input.after && position(row) <= input.through)
      .slice(0, input.limit);
    largest.push(part.length);
    return part;
  };
  const storage = {
    accountFeedStanding: () => ({
      ownerUserId: "ana",
      floor: 0,
      log: log.at(-1)?.relaySeq ?? 0,
      journal: journal.at(-1)?.journalCursor ?? 0,
    }),
    accountFeedLogRows: (input: {
      workspaceId: string;
      after: number;
      through: number;
      limit: number;
    }) => page(log, (row) => row.relaySeq, input),
    accountFeedJournalRows: (input: {
      workspaceId: string;
      after: number;
      through: number;
      limit: number;
    }) => page(journal, (row) => row.journalCursor, input),
    accountFeedThreadPaths: () => ({
      created: false,
      linkedObjectId: null,
      channelWireId: null,
      lastKnownPath: null,
      named: [],
    }),
    findChannelCreateKind: () => null,
  };
  const waits = createAccountFeedWaits(storage, new DiscussionActivityHub());
  const poll = async () => {
    const answers: AccountFeedAnswer[] = [];
    let since = "0.0.0";
    for (;;) {
      const answer = await readAccountFeed(storage, waits, {
        workspaceId: "trip",
        userId: "ana",
        caller: "phone",
        since,
        holdMs: 0,
        signal: new AbortController().signal,
        authorize: async () => {},
      });
      if ("replace" in answer) throw new Error("The feed answered replace.");
      if (answer.cursor === since) return answers;
      answers.push(answer);
      since = answer.cursor;
    }
  };
  return { poll, largest };
}

const range = <Row>(from: number, to: number, row: (position: number) => Row) =>
  Array.from({ length: to - from + 1 }, (_, index) => row(from + index));

describe("the change feed's parts", () => {
  it("reads at most 1,000 journal rows a part, and moves its journal position only past rows it read", async () => {
    const { poll, largest } = backlog(
      [],
      [
        ...range(1, 1_200, (journalCursor) => ({
          journalCursor,
          objectId: "page-a",
          path: "docs/a.md",
        })),
        ...range(1_201, 1_300, (journalCursor) => ({
          journalCursor,
          objectId: "page-b",
          path: "docs/b.md",
        })),
      ],
    );
    expect(await poll()).toEqual([
      { cursor: "0.0.1000", changed: { pages: ["page-a"] } },
      { cursor: "0.0.1300", changed: { pages: ["page-a", "page-b"] } },
    ]);
    expect(Math.max(...largest)).toBe(1_000);
  });
});

describe("whether saves left the file list as it was", () => {
  async function relay() {
    resetOpSeq();
    const storage = await testStorage();
    const handler = testHandler(storage);
    await claimWorkspace(handler, "ana", "trip");
    for (const content of ["one", "two"])
      storage.putBlob({
        workspaceId: "trip",
        sha256: sha256(content),
        content: Buffer.from(content),
        createdAtMs: 1,
      });
    const waits = createAccountFeedWaits(storage, new DiscussionActivityHub());
    /** Saves these moments in one push, and answers what the feed then says of them. */
    const save = async (...ops: ReturnType<typeof moment>[]) => {
      const since = currentAccountFeedCursor(storage, "trip");
      await appendLog(handler, "ana", "trip", ops);
      const answer = await readAccountFeed(storage, waits, {
        workspaceId: "trip",
        userId: "ana",
        caller: "phone",
        since,
        holdMs: 0,
        signal: new AbortController().signal,
        authorize: async () => {},
      });
      if ("replace" in answer) throw new Error("The feed answered replace.");
      return answer.changed;
    };
    return { storage, save };
  }
  const create = (path: string, objectId: string, options: MomentOptions = {}) =>
    moment(path, "one", { objectId, ...options });
  /** A save of a file that was at `from`, as an engine writes it. */
  const change = (
    objectId: string,
    from: string,
    to: string,
    operation: "write" | "rename" | "delete" = "write",
    payload: Record<string, unknown> = {},
  ) =>
    moment(to, "two", {
      objectId,
      operation,
      beforePath: from,
      beforeContent: "one",
      payload: { beforeObjectId: objectId, beforePath: from, ...payload },
    });
  const paths = (storage: Awaited<ReturnType<typeof relay>>["storage"]) =>
    storage.accountFeedFilePaths("trip").map(({ objectId, path }) => [objectId, path]);

  it("pages through deleted pages only, newest first", async () => {
    const { storage, save } = await relay();
    await save(
      create("a.md", "a"),
      create("b.MD", "b"),
      create("photo.png", "photo"),
      create("back.md", "back"),
    );
    for (const [id, path] of [
      ["a", "a.md"],
      ["photo", "photo.png"],
      ["back", "back.md"],
      ["b", "b.MD"],
    ] as const)
      await save(change(id, path, path, "delete"));
    await save(create("back.md", "back"));
    const read = (before: number, limit = 1) =>
      storage.accountDeletedPageRows({ workspaceId: "trip", before, limit });
    const [newest] = read(Number.MAX_SAFE_INTEGER);
    expect(newest?.objectId).toBe("b");
    const [older] = read(newest!.relaySeq);
    expect(older?.objectId).toBe("a");
    expect(read(older!.relaySeq)).toEqual([]);
    expect(storage.accountDeletedPageRows({ workspaceId: "other", before: 1e9, limit: 9 })).toEqual(
      [],
    );
  });

  it("says so for new content only, whatever the file", async () => {
    const { save } = await relay();
    await save(create("a.md", "a"), create("Tasks/collection.yaml", "schema"));
    expect(await save(change("a", "a.md", "a.md"))).toEqual({
      files: ["a"],
      pages: ["a"],
      fileListUnchanged: true,
    });
    expect(
      await save(
        change("a", "a.md", "a.md"),
        change("schema", "Tasks/collection.yaml", "Tasks/collection.yaml"),
      ),
    ).toMatchObject({ files: ["a", "schema"], fileListUnchanged: true });
  });

  it.each([
    ["a new file", () => create("b.md", "b")],
    ["a rename", () => change("a", "a.md", "b.md", "rename")],
    ["a move into a folder", () => change("a", "a.md", "Folder/a.md", "rename")],
    ["a delete", () => change("a", "a.md", "a.md", "delete")],
    ["another file at its path", () => create("a.md", "b")],
    [
      "the effect of a resolved conflict",
      () => change("a", "a.md", "a.md", "write", { conflictId: "conflict" }),
    ],
    [
      "a save that names another file as the one before it",
      () => change("a", "a.md", "a.md", "write", { beforeObjectId: "b" }),
    ],
    [
      "a save that says it was somewhere else before",
      () => change("a", "a.md", "a.md", "write", { beforePath: "b.md" }),
    ],
    [
      "a save that doesn't say where it was before",
      () => change("a", "a.md", "a.md", "write", { beforePath: undefined }),
    ],
    ["a save that says it stayed where the log never had it", () => change("a", "b.md", "b.md")],
  ])("doesn't for %s, alone or among saves of content", async (_name, op) => {
    const { save } = await relay();
    await save(create("a.md", "a"), create("c.md", "c"));
    expect(await save(op(), change("c", "c.md", "c.md"))).not.toHaveProperty("fileListUnchanged");
    const other = await relay();
    await other.save(create("a.md", "a"));
    const alone = await other.save(op());
    expect(alone.files).toHaveLength(1);
    expect(alone).not.toHaveProperty("fileListUnchanged");
  });

  it("doesn't for a file created again where it was deleted, in an answer of its own", async () => {
    const { save } = await relay();
    await save(create("a.md", "a"));
    await save(change("a", "a.md", "a.md", "delete"));
    expect(await save(create("a.md", "a"))).toEqual({ files: ["a"], pages: ["a"] });
  });

  it("puts each file where main last had it, whatever another version did since", async () => {
    const { storage, save } = await relay();
    await save(create("a.md", "a"), create("gone.md", "gone"));
    await save(
      change("a", "a.md", "b.md", "rename"),
      change("gone", "gone.md", "gone.md", "delete"),
    );
    expect(paths(storage)).toEqual([["a", "b.md"]]);
    await save(
      create("a.md", "a", { versionId: "draft" }),
      create("d.md", "d", { versionId: "draft" }),
    );
    expect(paths(storage)).toEqual([["a", "b.md"]]);
  });

  it("forgets where files were before a restore", async () => {
    const { storage, save } = await relay();
    await save(create("a.md", "a"), create("b.md", "b"));
    storage.claimWorkspaceIdentity({
      workspaceId: "trip",
      replicationEpoch: "epoch-1",
      streamIdentity: "stream-1",
    });
    expect(
      storage.rotateWorkspaceIdentity({
        workspaceId: "trip",
        ownerUserId: "ana",
        replicationEpoch: "epoch-2",
        streamIdentity: "stream-2",
        rotatedAtMs: 5,
      }),
    ).toBe("rotated");
    expect(paths(storage)).toEqual([]);
  });
});
