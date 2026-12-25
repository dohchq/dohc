import { afterEach, expect, it, vi } from "vitest";
import { DiscussionActivityHub } from "./discussionActivity";
import {
  RELAY_EXCHANGE_KEY,
  SHARE_WEB_ORIGIN,
  type ChatOp,
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  request,
  resolveTestActor,
  sequenced,
  testHandler,
  testStorage,
} from "./testing";
import { fileChanges, seedLog } from "./testing/chatHistory";

// An open chat holds one request until there is something to show. File changes
// alone don't end it. A message, a delete, a new Group and lost access do, also
// after file changes it has waited through.

afterEach(() => {
  vi.restoreAllMocks();
  return closeTestStorages();
});

const OWNER = "owner";
const WORKSPACE = "workspace-wait";
const GROUP = "wire-team";

const say = (messageId: string, threadId = "t-team") =>
  chatMessageAppend(messageId, threadId, "hello", { authorUserId: OWNER });

interface Page {
  messages: { messageId: string }[];
  deleted: { messageId: string }[];
  nextCursor: number;
  hasMore: boolean;
}

async function fixture() {
  const storage = await testStorage();
  const hub = new DiscussionActivityHub();
  const h = testHandler(storage, {
    discussionActivity: hub,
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
  let written = 0;
  /** Each call is one commit, so it wakes the readers that wait. */
  const append = (...ops: ChatOp[]) => {
    storage.appendLogBatch({
      workspaceId: WORKSPACE,
      originId: "desktop",
      ops: sequenced(ops, written).map(({ payload, ...op }) => ({
        ...op,
        payloadJson: JSON.stringify(payload),
      })),
    });
    written += ops.length;
  };
  append(
    chatChannelCreate(GROUP, { type: "both", folderPath: "team" }),
    chatThreadCreate("t-team", GROUP),
    say("first"),
  );
  const head = () => storage.shareLogHead(WORKSPACE);
  const pages = vi.spyOn(storage, "fetchChannelMessages");

  /** Asks for what came after `since`, and waits for it: in every Group as the owner, or in a share's one. */
  const follow = (options: { since?: number; hold?: number; shareId?: string } = {}) => {
    const { since = head(), hold = 30_000, shareId } = options;
    const query = new URLSearchParams({
      shareId: shareId ?? `owner:${WORKSPACE}`,
      ...(shareId ? { channelWireId: GROUP } : {}),
      since: String(since),
      hold: String(hold),
    });
    const answer = {
      response: null as Response | null,
      async page() {
        await vi.waitFor(() => expect(answer.response).not.toBeNull());
        expect(answer.response!.status).toBe(200);
        return (await json(answer.response!)) as unknown as Page;
      },
    };
    void h(
      new Request(`http://relay.test/sync/named-chat/messages?${query}`, {
        headers: {
          ...(shareId ? {} : { authorization: `DohcOwner ${WORKSPACE}` }),
          cookie: `session=${shareId ? "ana" : OWNER}`,
          origin: SHARE_WEB_ORIGIN,
          "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
        },
      }),
    ).then((response) => {
      answer.response = response;
    });
    return answer;
  };
  const waiting = () => vi.waitFor(() => expect(hub.stats().waiters).toBe(1));
  /** File changes the open request waits through, one commit each. */
  const editFiles = async (answer: { response: Response | null }, count: number) => {
    await waiting();
    for (const change of fileChanges(count)) {
      append(change);
      await waiting();
    }
    expect(answer.response).toBeNull();
  };
  return { storage, h, append, head, pages, follow, editFiles };
}

const ids = (page: Page) => page.messages.map((message) => message.messageId);

it("holds one request through 20 file changes, scans each once, and answers with the message after them", async () => {
  const f = await fixture();
  const start = f.head();
  const answer = f.follow();
  await f.editFiles(answer, 20);
  f.append(say("after"));
  const page = await answer.page();
  expect(ids(page)).toEqual(["after"]);
  // Two reads to start, then one a change, each from where the last one ended.
  expect(f.pages.mock.calls.map(([page]) => page.cursor)).toEqual([
    start,
    start,
    ...Array.from({ length: 21 }, (_, index) => start + index),
  ]);
  expect(page).toMatchObject({ nextCursor: f.head(), hasMore: false });
});

it("answers a delete at once after file changes", async () => {
  const f = await fixture();
  const answer = f.follow();
  await f.editFiles(answer, 3);
  const deleted = await f.h(
    request(
      OWNER,
      `/sync/${WORKSPACE}/chat/messages/first/delete`,
      jsonBody({ threadId: "t-team" }),
    ),
  );
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  const page = await answer.page();
  expect(page.messages).toEqual([]);
  expect(page.deleted).toMatchObject([{ messageId: "first" }]);
});

it("answers a new Group at once after file changes, so the page lists it", async () => {
  const f = await fixture();
  const answer = f.follow();
  await f.editFiles(answer, 3);
  f.append(chatChannelCreate("wire-new", { type: "both", folderPath: "new" }));
  expect(await answer.page()).toMatchObject({ messages: [], deleted: [], nextCursor: f.head() });
});

it("answers a Group made between two requests without waiting", async () => {
  const f = await fixture();
  const since = f.head();
  f.append(chatChannelCreate("wire-new", { type: "both", folderPath: "new" }));
  f.append(...fileChanges(1));
  expect(await f.follow({ since }).page()).toMatchObject({ messages: [], nextCursor: f.head() });
});

it("delivers a message sent after its Group's create arrived late", async () => {
  const f = await fixture();
  const first = f.follow();
  await f.editFiles(first, 1);
  // The thread and its message reach the log before the Group they are in.
  f.append(chatThreadCreate("t-late", "wire-late"), say("early", "t-late"));
  await f.editFiles(first, 1);
  f.append(chatChannelCreate("wire-late", { type: "both", folderPath: "late" }));
  const { nextCursor } = await first.page();
  const second = f.follow({ since: nextCursor });
  await f.editFiles(second, 1);
  f.append(say("later", "t-late"));
  expect(ids(await second.page())).toEqual(["later"]);
});

it("delivers a message that arrives together with its Group's late create", async () => {
  const f = await fixture();
  const answer = f.follow();
  await f.editFiles(answer, 1);
  f.append(chatThreadCreate("t-late", "wire-late"), say("early", "t-late"));
  await f.editFiles(answer, 1);
  f.append(
    chatChannelCreate("wire-late", { type: "both", folderPath: "late" }),
    say("later", "t-late"),
  );
  expect(ids(await answer.page())).toEqual(["later"]);
});

it("tells only a reader who can list a new channel about it", async () => {
  const f = await fixture();
  const owner = f.follow();
  await f.editFiles(owner, 1);
  f.append(chatChannelCreate("wire-dm", { kind: "dm" }));
  await f.editFiles(owner, 1);
  f.append(say("done"));
  expect(ids(await owner.page())).toEqual(["done"]);

  const shareId = await createShare(f.h, OWNER, WORKSPACE, {
    channelWireId: GROUP,
    access: "read-write",
    recipientUserId: "ana",
  });
  const ana = f.follow({ shareId });
  await f.editFiles(ana, 1);
  f.append(chatChannelCreate("wire-new", { type: "both", folderPath: "new" }));
  await f.editFiles(ana, 1);
  f.append(say("for-ana"));
  expect(ids(await ana.page())).toEqual(["for-ana"]);
});

it("returns the newest position when the wait runs out", async () => {
  const f = await fixture();
  const answer = f.follow({ hold: 400 });
  await f.editFiles(answer, 3);
  expect(await answer.page()).toMatchObject({
    messages: [],
    deleted: [],
    nextCursor: f.head(),
    hasMore: false,
  });
});

it("asks the reader to go on when more changed at once than one read scans", async () => {
  const f = await fixture();
  const answer = f.follow();
  await f.editFiles(answer, 1);
  seedLog(f.storage, WORKSPACE, "import", [...fileChanges(2_500), say("behind")]);
  f.append(...fileChanges(1));
  const page = await answer.page();
  expect(page).toMatchObject({ messages: [], hasMore: true });
  expect(ids(await f.follow({ since: page.nextCursor }).page())).toEqual(["behind"]);
});

it("ends with 404 at once when a share it waited on is taken away after file changes", async () => {
  const f = await fixture();
  const shareId = await createShare(f.h, OWNER, WORKSPACE, {
    channelWireId: GROUP,
    access: "read-write",
    recipientUserId: "ana",
  });
  const answer = f.follow({ shareId });
  await f.editFiles(answer, 3);
  const revoked = await f.h(request(OWNER, `/sync/shares/${shareId}/revoke`, { method: "POST" }));
  expect(revoked.status, await revoked.clone().text()).toBe(200);
  await vi.waitFor(() => expect(answer.response?.status).toBe(404));
});
