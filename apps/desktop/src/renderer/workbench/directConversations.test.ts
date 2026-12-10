// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDirectStore, directStore, useDirectUnread } from "./directConversations";
import { createDirectPreviewCache } from "./DirectAttachments";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type SessionEvent = { sessionKey: string | null; phase: "changing" | "ready" };

function fakeApi() {
  const sessionListeners = new Set<(event: SessionEvent) => void>();
  const api = {
    directConversations: vi.fn(async () => ({
      available: true as const,
      viewerId: "ana",
      scope: "a".repeat(64),
      conversations: [],
    })),
    directMarkRead: vi.fn(async () => undefined),
    directBlock: vi.fn(async () => undefined),
    onDirectChanged: vi.fn(() => () => {}),
    onCloudSessionChanged: vi.fn((listener: (event: SessionEvent) => void) => {
      sessionListeners.add(listener);
      return () => sessionListeners.delete(listener);
    }),
  };
  const emit = (event: SessionEvent) => {
    for (const listener of [...sessionListeners]) listener(event);
  };
  return { api, emit };
}

describe("direct store", () => {
  it("starts over on an account change made while no Chats view is open", async () => {
    const { api, emit } = fakeApi();
    const store = createDirectStore(api as unknown as Parameters<typeof createDirectStore>[0]);
    const stop = store.subscribe(() => {});
    emit({ sessionKey: "ana", phase: "ready" });
    await vi.waitFor(() => expect(store.snapshot().status).toBe("ready"));
    store.setDraft("new", "words for Ana's contacts");
    const firstSession = store.session();
    stop();

    // Chats is closed when the account changes in Settings.
    emit({ sessionKey: "bea", phase: "changing" });
    emit({ sessionKey: "bea", phase: "ready" });

    expect(store.draft("new")).toBe("");
    expect(store.session()).toBeGreaterThan(firstSession);
    expect(store.snapshot().status).toBe("loading");
  });

  it("keeps no read mark made before the list reads, so the same mark sends once it has", async () => {
    const { api } = fakeApi();
    api.directConversations.mockResolvedValue({
      available: true,
      viewerId: "ana",
      scope: "a".repeat(64),
      conversations: [
        {
          conversationId: "c1",
          person: { personId: "bob", name: "Bob", blocked: false },
          last: {
            seq: 7,
            messageId: "m7",
            authorId: "bob",
            authorName: "Bob",
            body: "hi",
            createdAtMs: 1,
          },
          unread: 1,
        },
      ] as never,
    });
    const store = createDirectStore(api as unknown as Parameters<typeof createDirectStore>[0]);
    store.markRead("c1", 7);
    expect(api.directMarkRead).not.toHaveBeenCalled();
    // The first view reads the list; no change of account clears anything in between.
    const stop = store.subscribe(() => {});
    await vi.waitFor(() => expect(store.snapshot().status).toBe("ready"));
    const ready = store.snapshot();
    expect(ready.status === "ready" ? ready.conversations[0]!.unread : null).toBe(1);
    store.markRead("c1", 7);
    expect(api.directMarkRead).toHaveBeenCalledWith({
      viewerId: "ana",
      scope: "a".repeat(64),
      conversationId: "c1",
      seq: 7,
    });
    stop();
  });

  it("evicts previewCache entries by total bytes with LRU ordering and skips single oversized entries", () => {
    const cache = createDirectPreviewCache(10, 100);
    cache.set(1, "a", "x".repeat(40));
    cache.set(1, "b", "y".repeat(40));
    expect(cache.stats()).toEqual({ size: 2, totalBytes: 80 });

    // Touch "a" so "b" becomes least recently used.
    expect(cache.get(1, "a")).toBe("x".repeat(40));
    cache.set(1, "c", "z".repeat(40));
    expect(cache.get(1, "b")).toBeUndefined();
    expect(cache.get(1, "a")).toBe("x".repeat(40));
    expect(cache.get(1, "c")).toBe("z".repeat(40));
    expect(cache.stats().totalBytes).toBeLessThanOrEqual(100);

    // Single entry exceeding cap is skipped without evicting existing entries.
    cache.set(1, "huge", "h".repeat(101));
    expect(cache.get(1, "huge")).toBeUndefined();
    expect(cache.stats()).toEqual({ size: 2, totalBytes: 80 });

    // Session bump clears cache, and stale-session writes never rewind or evict newer sessions.
    expect(cache.get(2, "a")).toBeUndefined();
    expect(cache.stats()).toEqual({ size: 0, totalBytes: 0 });
    cache.set(2, "fresh", "n".repeat(30));
    cache.set(1, "stale", "o".repeat(30));
    expect(cache.get(1, "stale")).toBeUndefined();
    expect(cache.get(2, "fresh")).toBe("n".repeat(30));
    expect(cache.stats()).toEqual({ size: 1, totalBytes: 30 });
  });
});

describe("useDirectUnread", () => {
  const list = (...conversations: Array<[string, number, boolean?]>) => ({
    available: true as const,
    viewerId: "ana",
    scope: "a".repeat(64),
    conversations: conversations.map(([id, unread, blocked = false]) => ({
      conversationId: id,
      person: { personId: id, name: id, blocked },
      last: {
        seq: 7,
        messageId: `m-${id}`,
        authorId: id,
        authorName: id,
        body: "hi",
        createdAtMs: 1,
      },
      unread,
    })) as never,
  });

  it("sums unread from people who aren't blocked, keeps it after a failed read, and renders nothing for the same sum", async () => {
    const { api } = fakeApi();
    api.directConversations.mockResolvedValue(list(["bob", 2], ["cy", 5, true], ["di", 1]));
    vi.stubGlobal("dohcDesktop", api);
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useDirectUnread(true);
    });
    await waitFor(() => expect(result.current).toBe(3));

    const settled = renders;
    api.directConversations.mockResolvedValueOnce(list(["bob", 1], ["cy", 9, true], ["di", 2]));
    await act(() => directStore().refresh());
    expect(result.current).toBe(3);
    expect(renders).toBe(settled);

    api.directConversations.mockRejectedValueOnce(new Error("offline"));
    await act(() => directStore().refresh());
    expect(directStore().snapshot()).toMatchObject({
      status: "ready",
      failure: expect.any(String),
    });
    expect(result.current).toBe(3);
  });
});
