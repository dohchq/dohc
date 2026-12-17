import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createShowOnPhone, type ShowOnPhoneSession } from "./showOnPhone";

function server(answer: () => Response | Promise<Response>) {
  const requests: Request[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return await answer();
  });
  return { fetch, requests };
}

const listing = (rows: Array<{ workspaceId: string; showOnPhone: boolean }>) =>
  Response.json({
    ok: true,
    workspaces: rows.map((row) => ({ ...row, name: null, canOpen: true })),
  });

function setup(answer: () => Response | Promise<Response>) {
  const relay = server(answer);
  let session: ShowOnPhoneSession | null = {
    generation: 1,
    relay: { baseUrl: "https://relay.test/", token: "token-1", fetch: relay.fetch },
    unauthorized: vi.fn(async () => undefined),
  };
  const errors: unknown[] = [];
  const showOnPhone = createShowOnPhone({
    session: async () => session,
    onError: (_message, error) => errors.push(error),
  });
  return {
    showOnPhone,
    relay,
    errors,
    session: () => session,
    setSession: (next: ShowOnPhoneSession | null) => {
      session = next;
    },
  };
}

describe("Show on phone", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("reads the account's workspaces once, with the session's bearer", async () => {
    const { showOnPhone, relay } = setup(() =>
      listing([
        { workspaceId: "shown", showOnPhone: true },
        { workspaceId: "hidden", showOnPhone: false },
      ]),
    );
    const answers = await Promise.all([
      showOnPhone.shows("shown"),
      showOnPhone.shows("hidden"),
      showOnPhone.shows("not-owned"),
    ]);
    expect(answers).toEqual([true, false, false]);
    expect(relay.requests).toHaveLength(1);
    expect(relay.requests[0]!.method).toBe("GET");
    expect(relay.requests[0]!.url).toBe("https://relay.test/sync/account/workspaces");
    expect(relay.requests[0]!.headers.get("authorization")).toBe("Bearer token-1");
  });

  describe("live notes", () => {
    it("reads live notes uncached with the session bearer and encodes the workspace id", async () => {
      let notes = [{ objectId: "obj-1", kinds: ["session"] }];
      const { showOnPhone, relay } = setup(() => Response.json({ notes }));
      expect(await showOnPhone.liveNotes("ws/a b")).toEqual(new Set(["obj-1"]));
      notes = [];
      expect(await showOnPhone.liveNotes("ws/a b")).toEqual(new Set());
      expect(relay.requests).toHaveLength(2);
      expect(relay.requests[0]!.method).toBe("GET");
      expect(relay.requests[0]!.url).toBe("https://relay.test/sync/ws%2Fa%20b/live-notes");
      expect(relay.requests[0]!.headers.get("authorization")).toBe("Bearer token-1");
    });

    it("fails closed when signed out, on server errors, or on an invalid body", async () => {
      const signedOut = setup(() => Response.json({ notes: [] }));
      signedOut.setSession(null);
      expect(await signedOut.showOnPhone.liveNotes("w")).toBeNull();
      expect(signedOut.errors).toEqual([]);

      const unavailable = setup(() => new Response("down", { status: 503 }));
      expect(await unavailable.showOnPhone.liveNotes("w")).toBeNull();
      expect(unavailable.errors).toHaveLength(1);

      const invalid = setup(() => Response.json({ notes: [{ objectId: "" }] }));
      expect(await invalid.showOnPhone.liveNotes("w")).toBeNull();
      expect(invalid.errors).toHaveLength(1);
    });
  });
});
