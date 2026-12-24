import { describe, expect, it, vi } from "vitest";
import { createAccountDevices, type AccountDevicesSession } from "./accountDevices";

const KEY = "https://relay.test#sam";
const COMPUTER = {
  sessionId: "computer",
  createdAtMs: 2,
  client: "dohc-desktop (Windows)",
  kind: "desktop",
  current: true,
};
const PHONE = {
  sessionId: "lost-phone",
  createdAtMs: 1,
  client: null,
  kind: "phone",
  current: false,
};
const REMOVE = { sessionKey: KEY, sessionId: "lost-phone" };

const listed = (...sessions: object[]) => Response.json({ ok: true, sessions });
const failed = (status: number) => new Response(null, { status });

/** Answers each request in turn; an Error is a request that never got an answer. */
function setup(...answers: (Response | Error)[]) {
  const requests: string[] = [];
  const authorization: (string | null)[] = [];
  const session: AccountDevicesSession = {
    sessionKey: KEY,
    relay: {
      baseUrl: "https://relay.test/",
      token: "token-1",
      fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push(`${request.method} ${new URL(request.url).pathname}`);
        authorization.push(request.headers.get("authorization"));
        const answer = answers.shift();
        if (!answer || answer instanceof Error) throw answer ?? new Error("unexpected request");
        return answer;
      }),
    },
    unauthorized: vi.fn(async () => undefined),
  };
  return { requests, authorization, session, devices: createAccountDevices(async () => session) };
}

const LIST = "GET /sync/account/sessions";
const REVOKE = "POST /sync/account/sessions/lost-phone/revoke";

describe("listing where the account is signed in", () => {
  it("reads the list with this computer's own sign-in", async () => {
    const { devices, requests, authorization } = setup(listed(COMPUTER, PHONE));
    await expect(devices.list({ sessionKey: KEY })).resolves.toEqual({
      status: "available",
      devices: [COMPUTER, PHONE],
    });
    expect(requests).toEqual([LIST]);
    expect(authorization).toEqual(["Bearer token-1"]);
  });

  it("reads a server that doesn't say the kind yet", async () => {
    const { kind: _kind, ...older } = PHONE;
    const { devices } = setup(listed(older));
    await expect(devices.list({ sessionKey: KEY })).resolves.toEqual({
      status: "available",
      devices: [{ ...PHONE, kind: null }],
    });
  });

  it("is unavailable when the server fails, and ends a sign-in the server refuses", async () => {
    await expect(setup(failed(503)).devices.list({ sessionKey: KEY })).resolves.toEqual({
      status: "unavailable",
    });
    const refused = setup(failed(401));
    await expect(refused.devices.list({ sessionKey: KEY })).resolves.toEqual({
      status: "signed-out",
    });
    expect(refused.session.unauthorized).toHaveBeenCalledOnce();
  });
});

describe("removing a device", () => {
  it("ends the sign-in on the server", async () => {
    const { devices, requests } = setup(Response.json({ ok: true, sessionId: "lost-phone" }));
    await expect(devices.remove(REMOVE)).resolves.toEqual({ status: "removed" });
    expect(requests).toEqual([REVOKE]);
  });

  it("says it is gone after a failure only when a fresh list no longer has it", async () => {
    // A proxy's page, a refusal sent as a success and an answer about another sign-in are no proof either.
    const unclear = [
      () => new Response("<html></html>"),
      () => Response.json({ ok: false }),
      () => Response.json({ ok: true, sessionId: "computer" }),
    ];
    for (const answer of unclear) {
      const { devices, requests } = setup(answer(), listed(COMPUTER, PHONE));
      await expect(devices.remove(REMOVE)).resolves.toEqual({
        status: "not-removed",
        devices: [COMPUTER, PHONE],
      });
      expect(requests).toEqual([REVOKE, LIST]);
    }
    for (const failure of [failed(404), failed(500), new Error("offline"), unclear[0]!()]) {
      const { devices, requests } = setup(failure, listed(COMPUTER));
      await expect(devices.remove(REMOVE)).resolves.toEqual({ status: "removed" });
      expect(requests).toEqual([REVOKE, LIST]);
    }
    const kept = setup(failed(500), listed(COMPUTER, PHONE));
    await expect(kept.devices.remove(REMOVE)).resolves.toEqual({
      status: "not-removed",
      devices: [COMPUTER, PHONE],
    });
    const refusedList = setup(failed(500), Response.json({ ok: false, sessions: [] }));
    await expect(refusedList.devices.remove(REMOVE)).resolves.toEqual({
      status: "not-removed",
      devices: null,
    });
    const offline = setup(new Error("offline"), new Error("offline"));
    await expect(offline.devices.remove(REMOVE)).resolves.toEqual({
      status: "not-removed",
      devices: null,
    });
  });

  it("sends nothing for an account this computer has left", async () => {
    const { devices, requests } = setup();
    const other = { ...REMOVE, sessionKey: "https://relay.test#ana" };
    await expect(devices.remove(other)).resolves.toEqual({ status: "signed-out" });
    await expect(devices.list({ sessionKey: other.sessionKey })).resolves.toEqual({
      status: "signed-out",
    });
    expect(requests).toEqual([]);
  });

  it("ends this computer's sign-in when the server refuses it, during the removal or the check", async () => {
    for (const answers of [[failed(401)], [failed(500), failed(401)]]) {
      const { devices, session } = setup(...answers);
      await expect(devices.remove(REMOVE)).resolves.toEqual({ status: "signed-out" });
      expect(session.unauthorized).toHaveBeenCalledOnce();
    }
  });
});
