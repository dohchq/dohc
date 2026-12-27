import { describe, expect, it, onTestFinished, vi } from "vitest";
import { RELAY_FETCH_TIMEOUT_MS } from "./sharedChannels";
import { createShowOnPhone, type ShowOnPhoneSession } from "./showOnPhone";

function installTestClock() {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

const listing = (rows: Array<{ workspaceId: string; showOnPhone: boolean }>) =>
  Response.json({
    ok: true,
    workspaces: rows.map((row) => ({ ...row, name: null, canOpen: true })),
  });

function setup(answer: (request: Request) => Response | Promise<Response>) {
  const requests: Request[] = [];
  let session: ShowOnPhoneSession | null = {
    generation: 1,
    relay: {
      baseUrl: "https://relay.test/",
      token: "token-1",
      async fetch(input, init) {
        const request = new Request(input, init);
        requests.push(request);
        return answer(request);
      },
    },
    unauthorized: async () => undefined,
  };
  const errors: unknown[] = [];
  const showOnPhone = createShowOnPhone({
    session: async () => session,
    onError: (_message, error) => errors.push(error),
  });
  return {
    showOnPhone,
    requests,
    errors,
    setSession: (next: ShowOnPhoneSession | null) => {
      session = next;
    },
  };
}

describe("Show on phone", () => {
  it("reads the account's workspaces once, with the session's bearer", async () => {
    const { showOnPhone, requests } = setup(() =>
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
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("GET");
    expect(requests[0]!.url).toBe("https://relay.test/sync/account/workspaces");
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer token-1");
  });

  it("refreshes the workspace list after three minutes", async () => {
    installTestClock();
    let shown = true;
    const { showOnPhone, requests } = setup(() =>
      listing([{ workspaceId: "w", showOnPhone: shown }]),
    );
    expect(await showOnPhone.shows("w")).toBe(true);
    shown = false;
    vi.advanceTimersByTime(3 * 60_000 - 1);
    expect(await showOnPhone.shows("w")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(await showOnPhone.shows("w")).toBe(false);
    expect(requests).toHaveLength(2);
  });

  describe("live notes", () => {
    it("aborts a stalled read at the relay deadline", async () => {
      installTestClock();
      const { showOnPhone, requests, errors } = setup(
        ({ signal }) =>
          new Promise<Response>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      );
      const notes = showOnPhone.liveNotes("w");
      await vi.advanceTimersByTimeAsync(RELAY_FETCH_TIMEOUT_MS - 1);
      expect(requests[0]!.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(requests[0]!.signal.aborted).toBe(true);
      expect(await notes).toBeNull();
      expect(errors).toEqual([new TypeError("timeout")]);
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
