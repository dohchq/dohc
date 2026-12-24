import { DATASET_STORAGE_FULL } from "@dohc/security-contract/dataset";
import { describe, expect, it, vi } from "vitest";
import { RelaySessionError } from "../mainChatIpcHandlers";
import {
  ipcWireError,
  isDatasetServerNotFound,
  readCollectionStorageFull,
  withErrorWords,
} from "../ipc/errorWords";
import { createRelayShareJson, relayShareErrorCopy } from "./relayShareJson";
import { retryAfterMs } from "./retryAfter";
import { SERVER_SESSION_ENDED } from "./relayShareResponses";

const credentials = {
  serverUrl: "https://account",
  relayUrl: "https://relay",
  userId: "old",
  token: "old-token",
};

async function refusal(session: { endedHere: boolean; endedBefore: boolean }) {
  const json = createRelayShareJson({
    fetch: async () => new Response(JSON.stringify({ ok: false }), { status: 401 }),
    unauthorized: async () => session.endedHere,
    sessionEnded: () => session.endedBefore,
  });
  const error = await json(credentials, "/sync/w/shares").catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(RelaySessionError);
  const { message, sessionWasCurrent } = error as RelaySessionError;
  return { message, sessionWasCurrent };
}

describe("a relay-share JSON call the relay refuses as signed out", () => {
  it("says to sign in again when it ended the session", async () => {
    expect(await refusal({ endedHere: true, endedBefore: false })).toEqual({
      message: SERVER_SESSION_ENDED,
      sessionWasCurrent: true,
    });
  });

  it("says to sign in again when the server already ended the session", async () => {
    expect(await refusal({ endedHere: false, endedBefore: true })).toEqual({
      message: SERVER_SESSION_ENDED,
      sessionWasCurrent: true,
    });
  });

  // After an account switch, the old account's request comes back refused, but
  // the person is signed in.
  it("says the session changed when another account is signed in", async () => {
    expect(await refusal({ endedHere: false, endedBefore: false })).toEqual({
      message: "Your server session changed. Try again.",
      sessionWasCurrent: false,
    });
  });
});

describe("the owner's Collection reads", () => {
  function server() {
    const waiting: Array<() => void> = [];
    let most = 0;
    const json = createRelayShareJson({
      fetch: async () => {
        await new Promise<void>((answer) => {
          waiting.push(answer);
          most = Math.max(most, waiting.length);
        });
        return new Response("{}", { headers: { "content-type": "application/json" } });
      },
      unauthorized: async () => false,
      sessionEnded: () => false,
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    return { json, waiting, most: () => most, settle };
  }

  const list = "/sync/w/datasets/00000000-0000-4000-8000-000000000001";

  it("go 4 at a time, and nothing else waits for them", async () => {
    const { json, waiting, most, settle } = server();
    const reads = ["", "/history?limit=50", "/permissions", "/artifacts", "/approval"]
      .concat("", "", "", "", "")
      .map((read) => json(credentials, `${list}${read}`));
    await settle();
    expect(waiting).toHaveLength(4);
    const others = [
      json(credentials, `${list}/invoke`, { method: "POST", body: "{}" }),
      json(credentials, `${list}/export`),
      json(credentials, `${list}/imports/00000000-0000-4000-8000-000000000002`),
      json(credentials, "/sync/shares/s/datasets"),
      json(credentials, "/sync/w/shares"),
    ];
    await settle();
    expect(waiting).toHaveLength(9);
    for (const answer of waiting.splice(4)) answer();
    await Promise.allSettled(others);
    for (let left = 10; left > 0; left -= 1) {
      expect(waiting).toHaveLength(Math.min(left, 4));
      waiting.shift()!();
      await settle();
    }
    await Promise.all(reads);
    expect(most()).toBe(9);
  });

  it("stops one waiting its turn as soon as it is cancelled, and never sends it", async () => {
    const { json, waiting, settle } = server();
    const reads = Array.from({ length: 4 }, () => json(credentials, list));
    const closing = new AbortController();
    const cancelled = json(credentials, list, { signal: closing.signal });
    closing.abort(new Error("closed"));
    await expect(cancelled).rejects.toThrow("closed");
    // Nobody is left to hear a second refusal, so one would end up unhandled and fail this run.
    await expect(json(credentials, list, { signal: closing.signal })).rejects.toThrow("closed");
    await settle();
    for (const answer of waiting.splice(0)) answer();
    await Promise.all(reads);
    await settle();
    expect(waiting).toHaveLength(0);
  });

  it("let the next one start when the server is slow to answer, and still get their answer", async () => {
    vi.useFakeTimers();
    try {
      const { json, waiting } = server();
      const reads = Array.from({ length: 5 }, () => json(credentials, list));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(waiting).toHaveLength(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(waiting).toHaveLength(5);
      for (const answer of waiting.splice(0)) answer();
      await expect(Promise.all(reads)).resolves.toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a canvas share the relay refuses", () => {
  const refused = (path: string, body: { code: string; error: string }, status: number) =>
    createRelayShareJson({
      fetch: async () => new Response(JSON.stringify({ ok: false, ...body }), { status }),
      unauthorized: async () => false,
      sessionEnded: () => false,
    })(credentials, path, { method: "POST", body: "{}" }).catch(
      (caught: unknown) => (caught as Error).message,
    );

  it("shows the relay's own words, as for a Room that hasn't synced or a second share", async () => {
    const room = {
      code: "invalid_chat",
      error: "The relay has not received this group yet. Try again after it syncs.",
    };
    const again = {
      code: "conflict",
      error: "This canvas is already shared with this person. Change its level instead.",
    };
    expect(await refused("/sync/w/canvas-shares", room, 400)).toBe(
      "The relay has not received this Room yet. Try again after it syncs.",
    );
    expect(await refused("/sync/w/canvas-shares", again, 409)).toBe(again.error);
    // A file share keeps its own words for the same code.
    expect(await refused("/sync/w/shares", room, 400)).toBe(
      "dohc cannot share this Group yet. Wait for it to sync, then try again.",
    );
  });

  it("says what a bare default means for a canvas, never the relay's code words", async () => {
    const canvas = "/sync/w/canvas-shares";
    expect(
      await refused(canvas, { code: "invalid_chat", error: "chat is not shareable" }, 400),
    ).toBe("This canvas's Room can't be shared.");
    expect(await refused(canvas, { code: "not_found", error: "not found" }, 404)).toBe(
      "Your server couldn't share this canvas. It may still be syncing, or the server may need an update.",
    );
    expect(await refused(canvas, { code: "not_found", error: " " }, 404)).toBe(
      "Your server couldn't share this canvas. It may still be syncing, or the server may need an update.",
    );
    const owned = {
      code: "not_found",
      error: "Only lists you own in this home can come with a canvas.",
    };
    expect(await refused(canvas, owned, 404)).toBe(owned.error);
    expect(await refused(canvas, { code: "conflict", error: "conflict" }, 409)).toBe(
      "dohc could not share this canvas. Try again.",
    );
  });
});

describe("a Resume the relay refuses for a document that moved", () => {
  it("says to check and try again, not to open a screen that is gone", () => {
    expect(relayShareErrorCopy(409, { error: "refused", movedTo: "Notes/plan.md" })).toBe(
      "Live editing could not resume for Notes/plan.md. Check where it stands now, then try again.",
    );
  });
});

describe("a Collection move's refusal", () => {
  const move =
    "/sync/w/datasets/00000000-0000-4000-8000-000000000001/imports/00000000-0000-4000-8000-000000000002";
  const refusal = async (response: Response, path = move) => {
    const json = createRelayShareJson({
      fetch: async () => response,
      unauthorized: async () => false,
      sessionEnded: () => false,
    });
    return await json(credentials, path, { method: "POST" }).then(
      () => null,
      (error: unknown) => error,
    );
  };

  it("keeps a proxy's status when its page isn't the server's answer", async () => {
    const page = (status: number) => new Response("<html>Too large</html>", { status });
    expect(await refusal(page(413))).toMatchObject({ status: 413 });
    expect(await refusal(new Response(null, { status: 408 }))).toMatchObject({ status: 408 });
    expect(await refusal(new Response(null, { status: 408 }), "/sync/w/datasets")).toMatchObject({
      status: 408,
    });
  });

  it("keeps how long the server asked to wait", async () => {
    const busy = (after: string) =>
      Response.json({ ok: false }, { status: 429, headers: { "retry-after": after } });
    expect(retryAfterMs(await refusal(busy("7200")))).toBe(7_200_000);
    expect(retryAfterMs(await refusal(busy("soon")))).toBeUndefined();
  });

  it("isn't taken for a Collection the server lost", async () => {
    const missing = Response.json({ ok: false, code: "not_found" }, { status: 404 });
    expect(isDatasetServerNotFound(await refusal(missing))).toBe(false);
  });
});

describe("a Collection the relay can't open", () => {
  const refused = (body: object) =>
    createRelayShareJson({
      fetch: async () =>
        new Response(JSON.stringify(body), { status: 503, headers: { "retry-after": "5" } }),
      unauthorized: async () => false,
      sessionEnded: () => false,
    })(credentials, "/sync/w/datasets/00000000-0000-4000-8000-000000000001/invoke", {
      method: "POST",
      body: "{}",
    }).catch((caught: unknown) => new Error(String(ipcWireError(caught))));

  it("says that storage is full in the server's words, after the error crosses to the window", async () => {
    const message =
      "This Collection can't open because this workspace has reached its storage limit. Its owner can permanently delete a Collection they don't need, or ask whoever runs the server for more room.";
    const error = await refused({ code: DATASET_STORAGE_FULL, message });
    expect(readCollectionStorageFull(error)).toBe(message);
    expect(withErrorWords("dohc could not load People.", error)).toBe(
      `dohc could not load People. ${message}`,
    );
  });

  it("keeps the plain words for any other cause", async () => {
    const error = await refused({ code: "worker_stopped", message: "internal text" });
    expect(readCollectionStorageFull(error)).toBeNull();
    expect(withErrorWords("dohc could not load People.", error)).not.toContain("internal text");
  });
});
