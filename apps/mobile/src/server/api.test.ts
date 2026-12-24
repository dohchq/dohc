import { describe, expect, it } from "vitest";
import { changeAgent, endSession, removeDevice, setShowOnPhone } from "./api";
import { createServerClient, ServerError } from "./client";
import { testServer } from "./testServer";

function client(server: ReturnType<typeof testServer>) {
  return createServerClient({
    origin: server.origin,
    token: "tok",
    fetch: server.fetch,
    signal: new AbortController().signal,
  });
}

const agent = (name: string) => ({
  agentId: "p-1",
  name,
  hue: "olive",
  status: "active",
  reportedProduct: null,
  reach: [],
});

describe("the account routes", () => {
  it("never send an ID that is empty or steps out of its path", async () => {
    const server = testServer();
    for (const id of ["", ".", ".."]) {
      await expect(endSession(client(server), id)).rejects.toEqual(new ServerError("invalid"));
      await expect(setShowOnPhone(client(server), id, false)).rejects.toEqual(
        new ServerError("invalid"),
      );
      await expect(changeAgent(client(server), id, { kind: "sign-out" })).rejects.toEqual(
        new ServerError("invalid"),
      );
    }
    expect(server.calls).toHaveLength(0);
  });
});

describe("removing a device", () => {
  const REVOKE = "/sync/account/sessions/lost/revoke";
  const LIST = "/sync/account/sessions";
  const device = (sessionId: string) => ({
    sessionId,
    createdAtMs: 1,
    client: null,
    kind: "phone",
    current: false,
  });
  const listed = (...ids: string[]) => ({
    status: 200,
    body: { ok: true, sessions: ids.map(device) },
  });

  it("trusts only an answer about that device", async () => {
    const server = testServer();
    server.on("POST", REVOKE, { status: 200, body: { ok: true, sessionId: "lost" } });
    await expect(removeDevice(client(server), "lost")).resolves.toEqual({ removed: true });
    expect(server.calls).toHaveLength(1);

    server.on("POST", REVOKE, { status: 200, body: { ok: true, sessionId: "another" } });
    server.on("GET", LIST, listed("lost"));
    await expect(removeDevice(client(server), "lost")).resolves.toEqual({
      list: [device("lost")],
      error: expect.any(ServerError),
    });
  });

  it("hands back the fresh list after a failure, with any device that signed in meanwhile", async () => {
    const server = testServer();
    server.on("POST", REVOKE, { status: 500, body: {} });
    server.on("GET", LIST, listed("new"));
    await expect(removeDevice(client(server), "lost")).resolves.toEqual({
      list: [device("new")],
      error: null,
    });
    server.on("GET", LIST, { status: 500, body: {} });
    await expect(removeDevice(client(server), "lost")).resolves.toEqual({
      list: null,
      error: expect.any(ServerError),
    });
  });
});

describe("an agent change", () => {
  const answer = (fields: object) => ({
    status: 200,
    body: {
      ok: true,
      revision: 7,
      agent: { ...agent("Helper"), reach: [{ workspaceId: "w", level: "comment" }], ...fields },
    },
  });

  it("puts each edit as the server takes it, and resolves the agent and revision it answers", async () => {
    const server = testServer();
    server.on("PUT", "/sync/personal-agents/p-1/name", answer({}));
    server.on("PUT", "/sync/personal-agents/p-1/hue", answer({ hue: "teal" }));
    server.on("PUT", "/sync/personal-agents/p-1/reach", answer({}));
    server.on("POST", "/sync/personal-agents/p-1/sign-out", answer({ status: "signed_out" }));
    const c = client(server);
    expect(await changeAgent(c, "p-1", { kind: "name", name: "Helper" })).toEqual({
      revision: 7,
      agent: {
        agentId: "p-1",
        name: "Helper",
        hue: "olive",
        status: "active",
        reach: [{ workspaceId: "w", level: "comment" }],
      },
    });
    await changeAgent(c, "p-1", { kind: "hue", hue: "teal" });
    await changeAgent(c, "p-1", {
      kind: "reach",
      reach: [{ workspaceId: "w", level: "comment" }],
      revision: 6,
    });
    expect((await changeAgent(c, "p-1", { kind: "sign-out" })).agent.status).toBe("signed_out");
    expect(server.calls.map((call) => [call.method, call.body])).toEqual([
      ["PUT", { name: "Helper" }],
      ["PUT", { hue: "teal" }],
      ["PUT", { reach: [{ workspaceId: "w", level: "comment" }], revision: 6 }],
      ["POST", undefined],
    ]);
  });

  it("rejects a stale reach with the server's conflict code", async () => {
    const server = testServer();
    server.on("PUT", "/sync/personal-agents/p-1/reach", {
      status: 409,
      body: { ok: false, error: "conflict", code: "conflict" },
    });
    await expect(
      changeAgent(client(server), "p-1", { kind: "reach", reach: [], revision: 1 }),
    ).rejects.toMatchObject({ problem: "refused", status: 409, code: "conflict" });
  });
});
