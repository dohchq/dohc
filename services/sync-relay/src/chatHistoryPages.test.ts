import { afterEach, describe, expect, it } from "vitest";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import type { ChatPageInput } from "./storage/log";
import {
  RELAY_EXCHANGE_KEY,
  SHARE_WEB_ORIGIN,
  type ChatOp,
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  inspectDatabase,
  json,
  jsonBody,
  logOp,
  request,
  resetOpSeq,
  resolveTestActor,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

// A page of the owner's chat history counts chat rows, however many files changed
// since. A follow still passes every log row, and so does everyone else's page:
// `expectHiddenChatUnseen` holds each of them to that.

afterEach(closeTestStorages);

const OWNER = "owner";
const WORKSPACE = "workspace-history";
const GROUP = "wire-team";
const OTHER_GROUP = "wire-other";
const FOUR_MIB = 4 * 1024 * 1024;

const say = (messageId: string, threadId = "t-team", options: Record<string, unknown> = {}) =>
  chatMessageAppend(messageId, threadId, "hello", { authorUserId: OWNER, ...options });
const many = <T>(count: number, make: (index: number) => T) =>
  Array.from({ length: count }, (_, index) => make(index));
const fileChange = (index: number, bytes = 0): ChatOp => ({
  opKind: "moment.append",
  payload: { path: `notes/${index}.md`, pad: "x".repeat(bytes) },
});

/** A log of two Groups with a thread each, then `ops`. Rows go straight in: a page reads only the log. */
async function fixture(ops: ChatOp[]) {
  resetOpSeq();
  const storage = await testStorage();
  const h = testHandler(storage, {
    lookupUserDisplayName: (userId: string) => `Name ${userId}`,
    namedBrowserSessionLimits: {
      maxSessions: 8,
      retentionMs: 60_000,
      maxPendingRequests: 8,
      maxRequestBytes: 100_000,
      maxResponseBytes: 200_000,
      timeoutMs: 1000,
    },
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    resolveActor: (incoming, workspaceId) => {
      const match = /^session=(\w+)$/u.exec(incoming.headers.get("cookie") ?? "");
      return match ? { userId: match[1]!, workspaceId } : resolveTestActor(incoming, workspaceId);
    },
  });
  storage.workspaces.claim({ workspaceId: WORKSPACE, ownerUserId: OWNER, createdAtMs: 1 });
  const db = inspectDatabase(storagePath(storage));
  const insert = db.prepare(`INSERT INTO sync_relay_log
    (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms) VALUES (?, 'seed', ?, ?, ?, 1)`);
  db.exec("BEGIN");
  [
    chatChannelCreate(GROUP, { type: "both", folderPath: "team" }),
    chatThreadCreate("t-team", GROUP),
    chatChannelCreate(OTHER_GROUP, { type: "both", folderPath: "other" }),
    chatThreadCreate("t-other", OTHER_GROUP),
    ...ops,
  ].forEach((op, seq) => insert.run(WORKSPACE, seq, op.opKind, JSON.stringify(op.payload)));
  db.exec("COMMIT");
  db.close();
  return { storage, h };
}

interface Page {
  messages: { messageId: string; body: string | null; deletedAtMs?: number }[];
  deleted?: { messageId: string }[];
  nextCursor: number;
  olderCursor?: number | null;
}

/** The owner's chat routes, as share-web calls them. */
async function chat(h: SyncRelayHandler, path: string, init: RequestInit = {}): Promise<Page> {
  const response = await h(
    new Request(`http://relay.test/sync/named-chat/${path}`, {
      ...init,
      headers: {
        ...Object.fromEntries(new Headers(init.headers)),
        authorization: `DohcOwner ${WORKSPACE}`,
        cookie: `session=${OWNER}`,
        origin: SHARE_WEB_ORIGIN,
        "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
      },
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await json(response)) as unknown as Page;
}
const read = (h: SyncRelayHandler, query: Record<string, string> = {}) =>
  chat(
    h,
    `messages?${new URLSearchParams({ shareId: `owner:${WORKSPACE}`, limit: "40", ...query })}`,
  );
/** Follows every Group at once, as an open browser page does. */
const follow = (h: SyncRelayHandler, since: number) =>
  read(h, { since: String(since), hold: "5000" });
const ids = (page: Page) => page.messages.map((message) => message.messageId);

describe("a page of the owner's chat history", () => {
  it.each([2_500, 10_000])("opens behind %i file changes with its messages", async (changes) => {
    const { storage, h } = await fixture([
      ...many(30, (index) => say(`m-${index}`)),
      ...many(changes, (index) => fileChange(index)),
    ]);
    const page = await read(h, { channelWireId: GROUP });
    expect(ids(page)).toEqual(many(30, (index) => `m-${29 - index}`));
    expect(page.olderCursor).toBeNull();
    expect(page.nextCursor).toBe(storage.shareLogHead(WORKSPACE));
    // An older page answers with the cursor it was asked for, not with a chat row it found.
    for (const before of [page.nextCursor, 1])
      expect((await read(h, { channelWireId: GROUP, before: String(before) })).nextCursor).toBe(
        before,
      );
  });

  it("follows from the end of a log with files and no messages, and hears the first message", async () => {
    const { storage, h } = await fixture(many(3, (index) => fileChange(index)));
    const page = await read(h, { channelWireId: GROUP });
    expect(page).toMatchObject({ messages: [], olderCursor: null });
    expect(page.nextCursor).toBe(storage.shareLogHead(WORKSPACE));
    const held = follow(h, page.nextCursor);
    await chat(
      h,
      "messages",
      jsonBody({
        shareId: `owner:${WORKSPACE}`,
        channelWireId: GROUP,
        id: "first",
        body: "the first message",
        authorKind: "human",
        lane: "chat",
      }),
    );
    expect((await held).messages).toEqual([expect.objectContaining({ body: "the first message" })]);
  });

  it("keeps a deleted message's line, and an open follow hears the delete", async () => {
    const { h } = await fixture([
      ...many(3, (index) => say(`m-${index}`)),
      ...many(2_500, (index) => fileChange(index)),
    ]);
    const { nextCursor } = await read(h, { channelWireId: GROUP });
    const held = follow(h, nextCursor);
    const deleted = await h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/chat/messages/m-1/delete`,
        jsonBody({ threadId: "t-team" }),
      ),
    );
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    expect((await held).deleted).toEqual([expect.objectContaining({ messageId: "m-1" })]);
    const page = await read(h, { channelWireId: GROUP });
    expect(ids(page)).toEqual(["m-2", "m-1", "m-0"]);
    expect(page.messages.map((message) => message.deletedAtMs !== undefined)).toEqual([
      false,
      true,
      false,
    ]);
    expect(page.messages[1]!.body).toBeNull();
  });

  it("reads at most 2,000 chat rows or 4 MiB of them, and says there is more", async () => {
    for (const [name, newer] of [
      ["rows", many(2_000, (index) => say(`o-${index}`, "t-other"))],
      ["bytes", [say("o-0", "t-other", { pad: "x".repeat(FOUR_MIB) })]],
    ] as const) {
      const { storage } = await fixture([say("m-0"), ...newer]);
      const page = (cursor: number | null) => older(storage, cursor);
      const first = page(null);
      expect(first, name).toMatchObject({ rows: [], hasMore: true });
      expect(page(first.nextCursor).rows, name).toEqual([
        expect.objectContaining({ payloadJson: expect.stringContaining('"m-0"') }),
      ]);
    }
    // A file change of any size counts toward neither.
    const { storage } = await fixture([say("m-0"), fileChange(0, FOUR_MIB)]);
    expect(older(storage, null)).toMatchObject({ rows: [expect.anything()], hasMore: false });
  });
});

it("moves an open follow for a new Group with no message, so the page reads its Group list again", async () => {
  const { storage, h } = await fixture([say("m-0")]);
  const since = storage.shareLogHead(WORKSPACE);
  const held = follow(h, since);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const created = await h(
    request(
      OWNER,
      `/sync/${WORKSPACE}/log`,
      jsonBody({
        originId: "origin-owner",
        ops: [
          logOp(
            "chat.channel.create",
            chatChannelCreate("wire-new", { folderPath: "new" }).payload,
          ),
        ],
      }),
    ),
  );
  expect(created.status, await created.clone().text()).toBe(200);
  const page = await held;
  expect(page.messages).toEqual([]);
  expect(page.nextCursor).toBeGreaterThan(since);
});

it("walks every chat row of a mixed log once, both ways, for every reader", async () => {
  const comment: ChatOp = {
    opKind: "chat.thread.create",
    payload: { threadId: "t-file", title: "", createdAtMs: 2, linkedObjectId: "object-plan" },
  };
  const threads = ["t-team", "t-other", "t-file"];
  const { storage } = await fixture([
    comment,
    ...many(400, (index): ChatOp[] => {
      const threadId = threads[index % threads.length]!;
      const marker = (opKind: string, messageId: string): ChatOp => ({
        opKind,
        payload: { threadId, messageId, authorUserId: OWNER, deletedAtMs: 2 },
      });
      return [
        ...many(index % 13, (file) => fileChange(file)),
        say(`m-${index}`, threadId, { authorUserId: index % 5 ? OWNER : "ana" }),
        ...(index % 7 ? [] : [marker("chat.message.tombstone", `d-${index}`)]),
        ...(index % 11 ? [] : [marker("chat.message.delete", `d-${index}`)]),
        ...(index % 17 ? [] : [marker("chat.reaction.set", `m-${index}`)]),
      ];
    }).flat(),
  ]);
  const log = storage.fetchLogPage({
    workspaceId: WORKSPACE,
    sinceRelaySeq: 0,
    limit: 10_000,
  }).rows;
  const kinds = ["chat.message.append", "chat.message.tombstone", "chat.message.delete"];
  const inThreads = (names: string[], author?: string) =>
    log
      .filter((row) => {
        const payload = JSON.parse(row.payloadJson) as { threadId: string; authorUserId: string };
        return (
          kinds.includes(row.opKind) &&
          names.includes(payload.threadId) &&
          (author === undefined || payload.authorUserId === author)
        );
      })
      .map((row) => row.relaySeq);
  type Reader = (page: ChatPageInput) => ReturnType<SyncRelayStorage["fetchChatMessages"]>;
  const readers: [string, Reader, number[]][] = [
    [
      "a Group",
      (page) => storage.fetchChatMessages({ ...page, channelWireId: GROUP }),
      inThreads(["t-team"]),
    ],
    [
      "one author",
      (page) => storage.fetchChatMessages({ ...page, channelWireId: GROUP, authorUserId: "ana" }),
      inThreads(["t-team"], "ana"),
    ],
    ["every Group", (page) => storage.fetchChannelMessages(page), inThreads(["t-team", "t-other"])],
    [
      "a thread",
      (page) => storage.fetchThreadMessages({ ...page, threadId: "t-other" }),
      inThreads(["t-other"]),
    ],
    [
      "a file's Comments",
      (page) => storage.fetchCommentMessages({ ...page, objectId: "object-plan", path: "plan.md" }),
      inThreads(["t-file"]),
    ],
  ];
  for (const [name, reader, expected] of readers) {
    expect(expected.length, name).toBeGreaterThan(20);
    for (const [direction, everyGroup] of [
      ["older", false],
      ["older", true],
      ["newer", false],
      ["newer", true],
    ] as const) {
      const walked: number[] = [];
      let cursor = direction === "older" ? null : 0;
      for (let more = true; more;) {
        const page = reader({ workspaceId: WORKSPACE, cursor, direction, limit: 7, everyGroup });
        walked.push(...page.rows.map((row) => row.relaySeq));
        cursor = page.nextCursor;
        more = page.hasMore;
      }
      expect(walked, `${name}, ${direction}, ${everyGroup}`).toEqual(
        direction === "older" ? expected.toReversed() : expected,
      );
    }
  }
});

function older(storage: SyncRelayStorage, cursor: number | null) {
  return storage.fetchChatMessages({
    workspaceId: WORKSPACE,
    channelWireId: GROUP,
    cursor,
    direction: "older",
    limit: 40,
    everyGroup: true,
  });
}
