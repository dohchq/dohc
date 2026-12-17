// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createGroupFollow, followMemberGroups, openMemberGroups } from "./memberWorkspace";
import { NamedChatError, type NamedChatChannel } from "./namedChat";
import { jsonResponse } from "./testing";

// A member's workspace page reads the workspace through the grant: its Groups,
// and one follow for all of them.

const message = (relaySeq: number, body: string, author = "ana") => ({
  relaySeq,
  messageId: `m${relaySeq}`,
  threadId: `t${relaySeq}`,
  authorUserId: author,
  authorDisplayName: author,
  authorKind: "human",
  authorOwnerDisplayName: null,
  createdAtMs: 1000,
  body,
  bodyTooLarge: false,
});
let visibility: DocumentVisibilityState;
beforeEach(() => {
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens every Group the member reaches, each with its own access", async () => {
  const fetch = vi.fn(async () =>
    jsonResponse({
      shareId: "share",
      userId: "sam",
      maxPostBytes: 9000,
      maxBodyBytes: 8000,
      moderates: false,
      channels: [
        {
          channelWireId: "wire-plans",
          name: "plans",
          kind: "channel",
          type: "posts",
          access: "read-write",
        },
        {
          channelWireId: "wire-food",
          name: "food",
          kind: "channel",
          type: "both",
          access: "read-only",
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetch);
  const opened = await openMemberGroups("grantId=grant-1", new AbortController().signal);
  expect(String((fetch.mock.calls[0] as unknown[])[0])).toBe(
    "/api/named-chat/channels?grantId=grant-1",
  );
  expect(opened).toEqual({
    shareId: "share",
    userId: "sam",
    maxPostBytes: 9000,
    maxBodyBytes: 8000,
    moderates: false,
    groups: [
      {
        shareId: "share",
        userId: "sam",
        channelWireId: "wire-plans",
        name: "plans",
        access: "read-write",
        type: "posts",
        maxPostBytes: 9000,
        maxBodyBytes: 8000,
      },
      {
        shareId: "share",
        userId: "sam",
        channelWireId: "wire-food",
        name: "food",
        access: "read-only",
        type: "both",
        maxPostBytes: 9000,
        maxBodyBytes: 8000,
      },
    ],
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      jsonResponse({
        shareId: "share",
        userId: "sam",
        maxPostBytes: 9000,
        maxBodyBytes: 8000,
        moderates: false,
        channels: [
          {
            channelWireId: "wire-plans",
            name: "plans",
            kind: "channel",
            type: "both",
            access: "owner",
          },
        ],
      }),
    ),
  );
  await expect(
    openMemberGroups("grantId=grant-1", new AbortController().signal),
  ).rejects.toBeInstanceOf(NamedChatError);
});

const group = (channelWireId: string): NamedChatChannel => ({
  shareId: "share",
  userId: "sam",
  channelWireId,
  name: channelWireId,
  access: "read-write",
  maxPostBytes: 9000,
  maxBodyBytes: 8000,
});
type Held = {
  since: number;
  signal: AbortSignal;
  answer(
    messages: Array<[string, number, string?]>,
    nextCursor: number,
    deleted?: Array<{ messageId: string; threadId: string; deletedAtMs: number }>,
  ): void;
  fail(error: unknown): void;
};
function heldFollows() {
  const held: Held[] = [];
  const follow = vi.fn(
    (_shareId: string, since: number, _hold: number, signal: AbortSignal) =>
      new Promise<Awaited<ReturnType<typeof followMemberGroups>>>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
          once: true,
        });
        const item: Held = {
          since,
          signal,
          fail: (error) => {
            held.splice(held.indexOf(item), 1);
            reject(error);
          },
          answer: (messages, nextCursor, deleted = []) => {
            held.splice(held.indexOf(item), 1);
            resolve({
              nextCursor,
              deleted,
              hasMore: false,
              messages: messages.map(([channelWireId, seq, author]) => ({
                channelWireId,
                message: { ...message(seq, `m${seq}`, author), linkAgent: false } as never,
              })),
            });
          },
        };
        held.push(item);
      }),
  );
  return { follow, open: () => held.filter((item) => !item.signal.aborted) };
}

it("ends every Group when the member is removed, and pauses while the tab is hidden", async () => {
  const { follow, open } = heldFollows(),
    onEnded = vi.fn();
  const hub = createGroupFollow({
    shareId: "share",
    userId: "sam",
    follow,
    onMessages: vi.fn(),
    onMoved: vi.fn(),
    onEnded,
  });
  hub.start();
  const signal = new AbortController().signal;
  const reading = hub.client(group("wire-plans"), false).follow(10, 30_000, signal);
  await vi.waitFor(() => expect(open()).toHaveLength(1));
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  expect(open()).toHaveLength(0);
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(open()).toHaveLength(1));
  open()[0]!.fail(new NamedChatError(404, "share_access_removed"));
  await expect(reading).rejects.toMatchObject({ status: 404 });
  expect(onEnded).toHaveBeenCalledWith("removed");
  hub.close();
});

it("offers Delete on a member's own messages, and on every message to the owner or an admin", () => {
  const { follow } = heldFollows();
  const hub = createGroupFollow({
    shareId: "share",
    userId: "sam",
    follow,
    onMessages: vi.fn(),
    onMoved: vi.fn(),
    onEnded: vi.fn(),
  });
  const own = { ...message(1, "mine", "sam"), linkAgent: false } as never,
    other = { ...message(2, "theirs", "ana"), linkAgent: false } as never,
    gone = { ...message(3, "", "sam"), body: null, linkAgent: false, deletedAtMs: 5 } as never;
  const member = hub.client(group("wire-plans"), false).remove!,
    admin = hub.client(group("wire-plans"), true).remove!;
  expect([own, other, gone].map((item) => member.can(item))).toEqual([true, false, false]);
  expect([own, other, gone].map((item) => admin.can(item))).toEqual([true, true, false]);
  hub.close();
});
