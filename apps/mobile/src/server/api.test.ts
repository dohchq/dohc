import { describe, expect, it } from "vitest";
import { changeAgent, endSession, listAgents, setShowOnPhone } from "./api";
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

  it("encode an ID as one segment", async () => {
    const server = testServer();
    server.on("POST", "/sync/account/sessions/a%2F..%2Fb/revoke", {
      status: 200,
      body: { ok: true },
    });
    await endSession(client(server), "a/../b");
    expect(server.paths()).toEqual(["POST /sync/account/sessions/a%2F..%2Fb/revoke"]);
  });

  it("take an agent name of up to 256 characters", async () => {
    const server = testServer();
    server.on(
      "GET",
      "/sync/personal-agents",
      {
        status: 200,
        body: { ok: true, revision: 1, agents: [agent("a".repeat(256))], workspaces: [] },
      },
      {
        status: 200,
        body: { ok: true, revision: 2, agents: [agent("a".repeat(257))], workspaces: [] },
      },
    );
    expect((await listAgents(client(server))).agents[0]!.name).toHaveLength(256);
    await expect(listAgents(client(server))).rejects.toEqual(new ServerError("invalid", 200));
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

  it("falls back to sign-out then remove when an older relay refuses removing an active agent", async () => {
    const server = testServer();
    let signedOut = false;
    server.on("POST", "/sync/personal-agents/p-1/remove", () =>
      signedOut
        ? {
            status: 200,
            body: {
              ok: true,
              revision: 9,
              agent: {
                agentId: "p-1",
                name: "Helper",
                hue: "olive",
                status: "removed",
                reach: [],
              },
            },
          }
        : { status: 409, body: { ok: false, error: "conflict", code: "conflict" } },
    );
    server.on("POST", "/sync/personal-agents/p-1/sign-out", () => {
      signedOut = true;
      return {
        status: 200,
        body: {
          ok: true,
          revision: 8,
          agent: {
            agentId: "p-1",
            name: "Helper",
            hue: "olive",
            status: "signed_out",
            reach: [],
          },
        },
      };
    });
    const intermediateStatuses: string[] = [];
    const result = await changeAgent(client(server), "p-1", { kind: "remove" }, (changed) => {
      intermediateStatuses.push(changed.agent.status);
    });
    expect(intermediateStatuses).toEqual(["signed_out"]);
    expect(result.agent.status).toBe("removed");
    expect(server.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "POST /sync/personal-agents/p-1/remove",
      "POST /sync/personal-agents/p-1/sign-out",
      "POST /sync/personal-agents/p-1/remove",
    ]);
  });
});
