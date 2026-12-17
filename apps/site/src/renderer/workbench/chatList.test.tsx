// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatChannelShareGrantRow,
  ChatChannelShareReceivedRow,
} from "../../../../desktop/src/ipc/bridgeContract";
import { ipcErrorMessage } from "../../../../desktop/src/renderer/ipcError";
import { WorkspaceSessionProvider } from "../../../../desktop/src/renderer/workspace/workspaceSession";
import { createChatList, useChatList, type ChatListOpening } from "./chatList";
import { inMemoryChat } from "../../../../desktop/src/renderer/workbench/chatThreadView.testHarness";

let chat = inMemoryChat();
let navigation = 0;
let repaints = 0;

function chatList(opening: ChatListOpening = { cached: null, seed: null }) {
  return createChatList({
    workspaceId: "workspace-a",
    opening,
    view: () => ({ navigation, scopeKey: null, navigator: true, localFirst: false }),
    repaint: () => {
      repaints += 1;
    },
  });
}

function grant(shareId: string, channelWireId: string): ChatChannelShareGrantRow {
  return {
    shareId,
    channelWireId,
    access: "read-write",
    recipientEmail: `${shareId}@example.com`,
    revokedAtMs: null,
  };
}

function invitation(shareId: string, channelWireId: string): ChatChannelShareReceivedRow {
  return { shareId, channelWireId, access: "read-write", granterEmail: "owner@example.com" };
}

function relay(rows: {
  granted?: ChatChannelShareGrantRow[];
  received?: ChatChannelShareReceivedRow[];
}) {
  return {
    state: "answered" as const,
    granted: rows.granted ?? [],
    received: rows.received ?? [],
    removed: [],
  };
}

const granted = (list: ReturnType<typeof chatList>) =>
  list.get().shares?.granted.map((row) => row.shareId);

beforeEach(() => {
  chat = inMemoryChat();
  vi.stubGlobal("dohcDesktop", chat.port);
  navigation = 0;
  repaints = 0;
});

describe("chat list", () => {
  it("lists the channels, then the shares of the channels it shows", async () => {
    chat.addChannel("design");
    const list = chatList();

    await list.read("asked");

    expect(list.get().overview).toMatchObject({
      status: "ready",
      channels: [expect.objectContaining({ id: "design" })],
    });
    expect(chat.calls("listChatChannelShares")).toEqual([
      { workspaceId: "workspace-a", channelWireIds: ["design"] },
    ]);
    expect(list.get().shares?.joined).toEqual([{ channelWireId: "design", joined: null }]);
    expect(list.get().sharesResolved).toBe(true);
  });

  it("never lets an older share answer overwrite a newer one", async () => {
    chat.addChannel("design");
    const list = chatList();
    await list.read("asked");
    chat.setRelay(relay({ granted: [grant("share-old", "design")] }));
    const releaseOlder = chat.hold("listChatChannelShares");
    const older = list.read("shares");
    chat.setRelay(relay({ granted: [grant("share-new", "design")] }));
    const releaseNewer = chat.hold("listChatChannelShares");
    const newer = list.read("shares");

    releaseNewer();
    await newer;
    releaseOlder();
    await older;

    expect(granted(list)).toEqual(["share-new"]);
  });

  it("does not let a joined-only correction swallow a full share read in flight", async () => {
    chat.addChannel("design");
    const list = chatList();
    await list.read("asked");
    chat.setRelay(relay({ granted: [grant("share-1", "design")] }));
    const release = chat.hold("listChatChannelShares");
    const full = list.read("shares");

    // The badge refresh asks only the joined lane, and its answer is newer.
    await list.read("activity");
    expect(chat.calls("listJoinedSharedChannels")).toHaveLength(1);
    release();
    await full;

    expect(granted(list)).toEqual(["share-1"]);
  });

  it("drops a list read once the person navigates, but keeps a share read", async () => {
    chat.addChannel("design");
    const list = chatList();
    const releaseList = chat.hold("listChatChannels");
    const asked = list.read("asked");
    navigation += 1;
    releaseList();
    await asked;
    expect(list.get().overview).toEqual({ status: "loading" });
    expect(chat.calls("listChatChannelShares")).toEqual([]);

    await list.read("asked");
    chat.setRelay(relay({ granted: [grant("share-1", "design")] }));
    const releaseShares = chat.hold("listChatChannelShares");
    const shares = list.read("shares");
    navigation += 1;
    releaseShares();
    await shares;
    expect(granted(list)).toEqual(["share-1"]);
  });

  it("clears the previous account's rows at once and refuses its answers in flight", async () => {
    chat.addChannel("design");
    chat.setRelay(
      relay({
        granted: [grant("share-a", "design")],
        received: [invitation("invite-a", "theirs")],
      }),
      "session-a",
    );
    const list = chatList();
    await list.read("asked");
    const before = list.get().account;
    const releaseOld = chat.hold("listChatChannelShares");
    const old = list.read("shares");
    chat.setRelay(relay({ granted: [grant("share-b", "design")] }), "session-b");
    const releaseNew = chat.hold("listChatChannelShares");

    expect(list.session({ sessionKey: "session-b", phase: "ready" })).toBe(true);
    expect(list.get().account).not.toBe(before);
    expect(list.get().shares).toMatchObject({ granted: [], received: [], sessionKey: "session-b" });
    // The new account's read names what the list shows now, not the previous
    // account's invitations.
    expect(chat.calls("listChatChannelShares").at(-1)).toEqual({
      workspaceId: "workspace-a",
      channelWireIds: ["design"],
    });

    releaseOld();
    await old;
    expect(granted(list)).toEqual([]);
    releaseNew();
    await vi.waitFor(() => expect(granted(list)).toEqual(["share-b"]));
  });

  it("keeps the rows through a rotation of the same session", async () => {
    chat.addChannel("design");
    chat.setRelay(relay({ granted: [grant("share-a", "design")] }), "session-a");
    const list = chatList();
    await list.read("asked");
    const account = list.get().account;

    expect(list.session({ sessionKey: "session-a", phase: "changing" })).toBe(false);
    expect(list.get().account).toBe(account);
    expect(granted(list)).toEqual(["share-a"]);
    expect(chat.calls("listChatChannelShares")).toHaveLength(1);
  });

  it("commits and repaints nothing once retired, even after a restart", async () => {
    chat.addChannel("design");
    const list = chatList();
    const release = chat.hold("listChatChannels");
    const read = list.read("asked");

    list.retire();
    list.start();
    release();
    await read;

    expect(list.get().overview).toEqual({ status: "loading" });
    expect(repaints).toBe(0);

    list.retire();
    await list.read("asked");
    expect(repaints).toBe(0);
  });

  it("keeps one badge listing in flight and runs one more pass for activity meanwhile", async () => {
    chat.addChannel("design");
    const list = chatList();
    await list.read("asked");
    const release = chat.hold("listChatChannels");
    const first = list.read("activity");
    await list.read("activity");
    await list.read("activity");
    expect(chat.calls("listChatChannels")).toHaveLength(2);

    release();
    await first;

    expect(chat.calls("listChatChannels")).toHaveLength(3);
  });

  it("shows a failure only for a read someone asked for", async () => {
    const list = chatList();
    chat.fail("listChatChannels");
    await list.read("background");
    expect(list.get().overview).toEqual({ status: "loading" });

    chat.fail("listChatChannels");
    await list.read("local");
    expect(list.get().overview).toEqual({
      status: "unavailable",
      message: ipcErrorMessage(new Error("Offline"), "dohc could not load Chats."),
    });
  });

  it("keeps the identity of what a commit did not write", async () => {
    chat.addChannel("design");
    const cached = {
      channels: [chat.addChannel("cached")],
      fileThreads: [],
      readAt: 1,
      shares: null,
      shareReadFailure: null,
    };
    const list = chatList({ cached, seed: null });
    const opened = list.get().overview;
    expect(opened.status === "ready" && opened.channels).toBe(cached.channels);

    await list.read("asked");
    const overview = list.get().overview;
    await list.read("shares");

    expect(list.get().overview).toBe(overview);
  });

  it("answers a created Group at once, and a read issued before it keeps the answer", async () => {
    chat.addChannel("design");
    const list = chatList();
    await list.read("asked");
    const release = chat.hold("listChatChannelShares");
    const earlier = list.read("shares");

    list.created(chat.addChannel("launch"));
    expect(list.get().shares?.joined).toContainEqual({ channelWireId: "launch", joined: null });
    release();
    await earlier;

    expect(list.get().shares?.joined).toContainEqual({ channelWireId: "launch", joined: null });
  });

  it("shows a revoke at once, and a listing issued before it cannot put the row back", async () => {
    chat.addChannel("design");
    chat.setRelay(relay({ granted: [grant("share-1", "design")] }));
    const list = chatList();
    await list.read("asked");
    const release = chat.hold("listChatChannelShares");
    const earlier = list.read("shares");

    list.revoked("share-1", {});
    expect(list.get().shares?.granted[0]?.revokedAtMs).toBeNull();
    list.revoked("share-1", list.get().account);
    expect(list.get().shares?.granted[0]?.revokedAtMs).not.toBeNull();
    release();
    await earlier;

    expect(list.get().shares?.granted[0]?.revokedAtMs).not.toBeNull();
  });

  it("counts only the share reads that start after a reveal", async () => {
    chat.addChannel("design");
    const list = chatList();
    await list.read("asked");
    chat.fail("listChatChannelShares");
    const release = chat.hold("listChatChannelShares");
    const before = list.read("shares");

    list.reveal();
    expect(list.get().invitation).toBe("waiting");
    release();
    await before;

    await vi.waitFor(() => expect(list.get().invitation).toBe("listed"));
  });
});

describe("useChatList", () => {
  it("reads after React retires and restarts the store", async () => {
    chat.addChannel("design");
    const wrapper = (props: { children: ReactNode }) => (
      <StrictMode>
        <WorkspaceSessionProvider workspaceId="workspace-a">
          {props.children}
        </WorkspaceSessionProvider>
      </StrictMode>
    );
    const { result } = renderHook(
      () =>
        useChatList({
          workspaceId: "workspace-a",
          opening: () => ({ cached: null, seed: null }),
          navigation: () => 0,
          scopeKey: null,
          navigator: true,
          localFirst: false,
        }),
      { wrapper },
    );

    await act(() => result.current[0].read("asked"));

    expect(result.current[1].overview).toMatchObject({ status: "ready" });
  });
});
