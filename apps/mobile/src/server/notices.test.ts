import { afterEach, describe, expect, it, vi } from "vitest";
import { createServerClient, type Fetch } from "./client";
import { noticePage, sendNoticeMarks } from "./notices";
import { noticePageBody, relayRow } from "./testServer";

const ORIGIN = "https://dohc.example.com";

const page = (notices: unknown[], fields: Record<string, unknown> = {}) =>
  noticePageBody(notices, { nextCursor: "7", ...fields });

afterEach(() => void vi.useRealTimers());

describe("a page of Notices", () => {
  it("refuses the whole page when one live row is malformed", () => {
    expect(noticePage(page([relayRow("a"), relayRow("b", { title: "" })]))).toBeNull();
    expect(noticePage(page([relayRow("a", { workspaceId: null })]))).toBeNull();
    expect(noticePage(page([relayRow("a", { recipientShareId: "s1" })]))).toBeNull();
    expect(noticePage(page([relayRow("a", { target: { secret: "x" } })]))).toBeNull();
    expect(noticePage(page([relayRow("a", { readAtMs: "soon" })]))).toBeNull();
    expect(noticePage(page([], { hasMore: "yes" }))).toBeNull();
  });

  it("keeps a live row's fields, and none of the sender's IDs", () => {
    const [change] = noticePage(page([relayRow("a")]))?.changes ?? [];
    expect(change).toEqual({
      gone: false,
      record: {
        noticeId: "a",
        changeSeq: 1,
        workspaceId: "w1",
        recipientShareId: null,
        kind: "agent-run",
        senderKind: "agent",
        senderLabel: "Nova",
        title: "Nova replied (a)",
        body: "The train leaves at 8:09.",
        target: { thread: "thread-1", message: "m-1" },
        createdAtMs: 1000,
        readAtMs: null,
        dismissedAtMs: null,
        expiresAtMs: 10_000_000,
      },
    });
  });
});

describe("reading and marking Notices", () => {
  function client(fetch: Fetch) {
    return createServerClient({
      origin: ORIGIN,
      token: "t",
      fetch,
      signal: new AbortController().signal,
    });
  }

  it("sends exactly the marks with their keys, in the phone's scope, and reads the keys the relay repeated", async () => {
    const sent: { url: string; body: string | undefined }[] = [];
    const answers: unknown[] = [
      { ok: true, dismissed: [] },
      { ok: true, dismissed: [], repeated: ["k-1"] },
      { ok: true, dismissed: [], repeated: [7] },
    ];
    const fetch: Fetch = async (url, init) => {
      sent.push({ url, body: init.body });
      const body = answers.shift();
      return { status: 200, json: async () => body };
    };
    const send = () =>
      sendNoticeMarks(
        client(fetch),
        [{ key: "k-1", noticeId: "a", mark: "restore" }],
        new AbortController().signal,
      );
    await expect(send()).resolves.toEqual(new Set());
    expect(sent).toEqual([
      {
        url: `${ORIGIN}/sync/notices/marks?scope=phone`,
        body: JSON.stringify({ marks: [{ noticeId: "a", mark: "restore", key: "k-1" }] }),
      },
    ]);
    await expect(send()).resolves.toEqual(new Set(["k-1"]));
    await expect(send()).rejects.toMatchObject({ problem: "invalid" });
  });
});
