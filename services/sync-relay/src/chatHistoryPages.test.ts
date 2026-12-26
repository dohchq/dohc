import { GENERAL_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import { afterEach, expect, it, vi } from "vitest";
import { CHAT_HISTORY_WINDOWS } from "./namedRecipientChat";
import type { SyncRelayHandler } from "./server";
import { CHAT_HISTORY_SCAN_WINDOW } from "./storage/log";
import {
  RELAY_EXCHANGE_KEY,
  SHARE_WEB_ORIGIN,
  type ChatOp,
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  json,
  jsonBody,
  request,
  resolveTestActor,
  testHandler,
  testStorage,
} from "./testing";
import {
  expectHiddenChatUnseen,
  fileChanges,
  many,
  seedLog,
  watchWindows,
} from "./testing/chatHistory";

// A page of older messages reads on past windows with none, so one request
// finds them however many files changed since. These read as the home's owner
// does in a browser. Each other reader's own test file holds it to the same.

afterEach(() => {
  vi.restoreAllMocks();
  return closeTestStorages();
});

const OWNER = "owner";
const WORKSPACE = "workspace-history";
const GROUP = "wire-team";

const say = (messageId: string, threadId = "t-team", options: Record<string, unknown> = {}) =>
  chatMessageAppend(messageId, threadId, "hello", { authorUserId: OWNER, ...options });

/** A home with two Groups, a thread in each, then `ops`. */
async function fixture(ops: ChatOp[]) {
  const storage = await testStorage();
  const h = testHandler(storage, {
    lookupUserDisplayName: (userId: string) => `Name ${userId}`,
    namedBrowserSessionLimits: {
      maxSessions: 8,
      retentionMs: 60_000,
      maxPendingRequests: 8,
      maxRequestBytes: 100_000,
      maxResponseBytes: 200_000,
      timeoutMs: 30_000,
    },
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    resolveActor: (incoming, workspaceId) => {
      const match = /^session=(\w+)$/u.exec(incoming.headers.get("cookie") ?? "");
      return match ? { userId: match[1]!, workspaceId } : resolveTestActor(incoming, workspaceId);
    },
  });
  storage.workspaces.claim({ workspaceId: WORKSPACE, ownerUserId: OWNER, createdAtMs: 1 });
  seedLog(storage, WORKSPACE, "seed", [
    chatChannelCreate(GROUP, { type: "both", folderPath: "team" }),
    chatThreadCreate("t-team", GROUP),
    chatChannelCreate("wire-other", { type: "both", folderPath: "other" }),
    chatThreadCreate("t-other", "wire-other"),
    ...ops,
  ]);
  return { storage, h };
}

interface Page {
  messages: { messageId: string; relaySeq: number; body: string | null; deletedAtMs?: number }[];
  nextCursor: number;
  olderCursor: number | null;
}

/** The owner's chat routes, as share-web calls them. */
const chat = (h: SyncRelayHandler, path: string, init: RequestInit = {}) =>
  h(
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
const messages = (query: Record<string, string>) =>
  `messages?${new URLSearchParams({ shareId: `owner:${WORKSPACE}`, limit: "40", ...query })}`;
async function page(h: SyncRelayHandler, query: Record<string, string>): Promise<Page> {
  const response = await chat(h, messages(query));
  expect(response.status, await response.clone().text()).toBe(200);
  return (await json(response)) as unknown as Page;
}
const read = (h: SyncRelayHandler, query: Record<string, string> = {}) =>
  page(h, { channelWireId: GROUP, ...query });
/** Every Group at once, as an open browser page follows. */
const follow = (h: SyncRelayHandler, since: number, limit = 40) =>
  page(h, { since: String(since), limit: String(limit) });
const ids = (page: Page) => page.messages.map((message) => message.messageId);

it.each([2_500, 10_000])("opens a chat behind %i file changes with its messages", async (count) => {
  const { storage, h } = await fixture([
    ...many(30, (index) => say(`m-${index}`)),
    ...fileChanges(count),
  ]);
  const page = await read(h);
  expect(ids(page)).toEqual(many(30, (index) => `m-${29 - index}`));
  expect(page).toMatchObject({ olderCursor: null, nextCursor: storage.shareLogHead(WORKSPACE) });
});

it("answers with none after eight windows, and reads on from there when asked", async () => {
  const rows = CHAT_HISTORY_WINDOWS * CHAT_HISTORY_SCAN_WINDOW;
  const { storage, h } = await fixture([say("m-0"), say("m-1"), ...fileChanges(rows)]);
  const head = storage.shareLogHead(WORKSPACE);
  const windows = watchWindows(storage);
  const page = await read(h);
  expect(windows).toHaveBeenCalledTimes(8);
  expect(page).toMatchObject({ messages: [], nextCursor: head, olderCursor: head - rows + 1 });
  expect(ids(await read(h, { before: String(page.olderCursor) }))).toEqual(["m-1", "m-0"]);
});

it("leaves a message posted between two windows to the follow", async () => {
  const { storage, h } = await fixture([say("m-0"), ...fileChanges(2_500)]);
  const head = storage.shareLogHead(WORKSPACE);
  watchWindows(storage, () => seedLog(storage, WORKSPACE, "late", [say("late")]));
  const page = await read(h);
  expect(ids(page)).toEqual(["m-0"]);
  expect(page.nextCursor).toBe(head);
  expect(ids(await follow(h, page.nextCursor))).toEqual(["late"]);
});

it("reads the window with the messages again once it has an agent's person's name", async () => {
  const agent = { authorKind: "agent", authorUserId: "ana", authorDisplayName: "Planner" };
  const { storage, h } = await fixture([say("m-0", "t-team", agent), ...fileChanges(2_500)]);
  const head = storage.shareLogHead(WORKSPACE);
  const windows = watchWindows(storage, () => seedLog(storage, WORKSPACE, "late", [say("late")]));
  const page = await read(h);
  expect(page.messages).toEqual([
    expect.objectContaining({ messageId: "m-0", authorOwnerDisplayName: "Name ana" }),
  ]);
  expect(page.nextCursor).toBe(head);
  const cursors = windows.mock.calls.map(([input]) => input.cursor);
  expect(cursors).toEqual([null, head - 1_999, head - 1_999]);
});

it("keeps the line of a message deleted since, however far back it is", async () => {
  const { h } = await fixture([...many(3, (index) => say(`m-${index}`)), ...fileChanges(2_500)]);
  const deleted = await h(
    request(OWNER, `/sync/${WORKSPACE}/chat/messages/m-1/delete`, jsonBody({ threadId: "t-team" })),
  );
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  const page = await read(h);
  expect(ids(page)).toEqual(["m-2", "m-1", "m-0"]);
  expect(page.messages.map((message) => message.body)).toEqual(["hello", null, "hello"]);
  expect(page.messages[1]!.deletedAtMs).toEqual(expect.any(Number));
});

it("shows nothing of where chats outside Groups have messages", async () => {
  const { storage, h } = await fixture([chatThreadCreate("t-general", GENERAL_CHANNEL_WIRE_ID)]);
  await expectHiddenChatUnseen(storage, WORKSPACE, {
    seen: (id) => say(id),
    hidden: (id, pad) => say(id, "t-general", { pad }),
    windows: CHAT_HISTORY_WINDOWS,
    read: ({ limit, before }) =>
      chat(
        h,
        messages({
          channelWireId: GROUP,
          limit: String(limit),
          ...(before === undefined ? {} : { before: String(before) }),
        }),
      ),
  });
});

it("walks each message once, both ways, past gaps of every size", async () => {
  const gaps = [0, 1, 7, 1_999, 2_000, 2_001, 4_500, 16_100];
  const { storage, h } = await fixture(
    gaps.flatMap((gap, index) => [
      ...many(9, (each) => say(`m-${index}-${each}`)),
      say(`o-${index}`, "t-other"),
      ...fileChanges(gap),
    ]),
  );
  const expected = gaps.flatMap((_gap, index) => many(9, (each) => `m-${index}-${each}`));
  const back: string[] = [];
  for (let before: number | null = null, first = true; first || before !== null; first = false) {
    const page: Page = await read(h, {
      limit: "7",
      ...(before === null ? {} : { before: String(before) }),
    });
    back.push(...ids(page));
    before = page.olderCursor;
  }
  expect(back).toEqual(expected.toReversed());
  const forward: string[] = [];
  const head = storage.shareLogHead(WORKSPACE);
  for (let since = 0; since < head;) {
    const page = await follow(h, since, 7);
    forward.push(...ids(page));
    since = page.nextCursor;
  }
  expect(forward.filter((id) => id.startsWith("m-"))).toEqual(expected);
});
