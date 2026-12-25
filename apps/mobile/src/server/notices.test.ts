import { describe, expect, it } from "vitest";
import { createServerClient, type Fetch } from "./client";
import { sendNoticeMarks } from "./notices";

const ORIGIN = "https://dohc.example.com";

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
