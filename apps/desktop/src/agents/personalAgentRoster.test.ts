import { describe, expect, it, vi } from "vitest";
import type { PersonalAgentsEvent } from "../ipc/bridgeContract";
import { createPersonalAgentRoster, type PersonalAgentSession } from "./personalAgentRoster";

// The roster cache in main against a fake relay: it reads the roster once,
// reads again only when a notice page carries another revision, and keeps
// each change the relay answers without a stale read putting it back.

const KEY = "https://server.test#https://relay.test#ana";
const AGENT_ID = `p-${"a".repeat(26)}`;

type RelayAgent = {
  agentId: string;
  name: string;
  hue: string;
  reportedProduct: string | null;
  reportedVersion: string | null;
  status: "active" | "signed_out" | "removed";
  createdAtMs: number;
  signedInAtMs: number | null;
  lastActionAtMs: number | null;
  reach: { workspaceId: string; level: "view" | "comment" | "edit" }[];
};

interface FakeRelay {
  revision: number;
  agents: RelayAgent[];
  requests: string[];
  bodies: unknown[];
  refuse: number | null;
  holdReads: boolean;
  held: Array<() => void>;
  offline: boolean;
  fetch: typeof fetch;
}

function relayAgent(overrides: Partial<RelayAgent> = {}): RelayAgent {
  return {
    agentId: AGENT_ID,
    name: "Grok Bot",
    hue: "teal",
    reportedProduct: "Grok",
    reportedVersion: "4.1",
    status: "active",
    createdAtMs: 1,
    signedInAtMs: 5,
    lastActionAtMs: null,
    reach: [{ workspaceId: "ws-1", level: "view" }],
    ...overrides,
  };
}

function fakeRelay(agents: RelayAgent[] = [relayAgent()]): FakeRelay {
  const relay: FakeRelay = {
    revision: 3,
    agents,
    requests: [],
    bodies: [],
    refuse: null,
    holdReads: false,
    held: [],
    offline: false,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      relay.requests.push(`${request.method} ${path}`);
      if (relay.offline) throw new TypeError("fetch failed");
      if (request.method === "GET" && path === "/sync/personal-agents") {
        const answer = {
          ok: true,
          revision: relay.revision,
          agents: relay.agents.map((agent) => ({ ...agent })),
          workspaces: [{ workspaceId: "ws-1", name: "Trip", role: "owner" }],
        };
        if (relay.holdReads) await new Promise<void>((resolve) => relay.held.push(resolve));
        return Response.json(answer);
      }
      if (relay.refuse !== null)
        return Response.json({ ok: false, error: "refused" }, { status: relay.refuse });
      const [, id, kind] = /^\/sync\/personal-agents\/([^/]+)\/([a-z-]+)$/u.exec(path) ?? [];
      const agent = relay.agents.find((entry) => entry.agentId === decodeURIComponent(id ?? ""));
      if (!agent) return Response.json({ ok: false, error: "not found" }, { status: 404 });
      const body =
        request.method === "PUT"
          ? ((await request.json()) as Partial<RelayAgent> & { revision?: number })
          : {};
      if (request.method === "PUT") relay.bodies.push(body);
      if (kind === "reach" && body.revision !== relay.revision)
        return Response.json({ ok: false, error: "conflict" }, { status: 409 });
      if (kind === "name" && body.name) agent.name = body.name;
      if (kind === "hue" && body.hue) agent.hue = body.hue;
      if (kind === "reach" && body.reach) agent.reach = body.reach;
      if (kind === "sign-out") agent.status = "signed_out";
      if (kind === "remove") agent.status = "removed";
      if (kind === "restore") agent.status = "signed_out";
      relay.revision += 1;
      return Response.json({ ok: true, revision: relay.revision, agent: { ...agent } });
    },
  };
  return relay;
}

function setup(relay: FakeRelay, signedIn: { key: string } | null = { key: KEY }) {
  const pushed: PersonalAgentsEvent[] = [];
  const unauthorized = vi.fn(async () => {});
  const session = (): PersonalAgentSession | null =>
    signedIn && {
      key: signedIn.key,
      origin: "https://relay.test",
      relay: { baseUrl: "https://relay.test", token: "user:ana", fetch: relay.fetch },
      isCurrent: () => true,
      unauthorized,
    };
  const roster = createPersonalAgentRoster({
    session: async () => session(),
    onChanged: (view) => {
      pushed.push(view);
    },
  });
  return { roster, pushed, unauthorized };
}

function names(view: PersonalAgentsEvent): string[] {
  return view.accounts.flatMap(
    (account) => account.roster?.agents.map((agent) => agent.name) ?? [],
  );
}

function reads(relay: FakeRelay): number {
  return relay.requests.filter((request) => request === "GET /sync/personal-agents").length;
}

describe("the personal agents roster in main", () => {
  it("reads again only when a notice page carries another revision", async () => {
    const relay = fakeRelay();
    const { roster, pushed } = setup(relay);
    await roster.read(false);

    roster.revisionSeen(KEY, 3);
    expect(reads(relay)).toBe(1);

    relay.agents[0]!.name = "Iris";
    relay.revision = 4;
    roster.revisionSeen(KEY, 4);
    await vi.waitFor(() => expect(names(roster.view())).toEqual(["Iris"]));
    expect(reads(relay)).toBe(2);
    expect(names(pushed.at(-1)!)).toEqual(["Iris"]);
    expect(roster.view().accounts[0]?.roster?.revision).toBe(4);
  });

  it("keeps a read that started before a change from putting back what it replaced", async () => {
    const relay = fakeRelay();
    const { roster, pushed } = setup(relay);
    await roster.read(false);

    relay.holdReads = true;
    roster.revisionSeen(KEY, 9);
    await vi.waitFor(() => expect(relay.held).toHaveLength(1));
    await roster.change(KEY, AGENT_ID, { kind: "name", name: "Iris" }, "rename Grok Bot");
    const renamedAt = pushed.length;
    expect(names(pushed.at(-1)!)).toEqual(["Iris"]);

    relay.holdReads = false;
    relay.held.shift()!();
    await vi.waitFor(() => expect(reads(relay)).toBe(3));
    await vi.waitFor(() => expect(roster.view().accounts[0]?.roster?.revision).toBe(4));
    expect(pushed.slice(renamedAt).every((view) => names(view).join() === "Iris")).toBe(true);
  });

  it("keeps a newer roster when a change's answer arrives after it", async () => {
    const relay = fakeRelay();
    const { roster, pushed } = setup(relay);
    await roster.read(false);

    // The change lands at revision 4, then another device clears the reach at
    // revision 5, and the roster reads that before the change's answer arrives.
    const relayFetch = relay.fetch;
    relay.fetch = async (input, init) => {
      const answer = await relayFetch(input, init);
      if (new Request(input, init).method !== "PUT") return answer;
      relay.agents[0]!.reach = [];
      relay.revision += 1;
      roster.revisionSeen(KEY, relay.revision);
      await vi.waitFor(() => expect(roster.view().accounts[0]?.roster?.revision).toBe(5));
      return answer;
    };
    await roster.change(KEY, AGENT_ID, { kind: "name", name: "Iris" }, "rename Grok Bot");

    const readAt = pushed.findIndex((view) => view.accounts[0]?.roster?.revision === 5);
    expect(
      pushed.slice(readAt).map((view) => view.accounts[0]?.roster?.agents[0]?.reach),
    ).not.toContainEqual([{ workspaceId: "ws-1", level: "view" }]);
  });

  it("drops a removed agent and brings it back signed out on undo", async () => {
    const relay = fakeRelay([relayAgent({ status: "signed_out" })]);
    const { roster } = setup(relay);
    await roster.read(false);

    const removed = await roster.change(KEY, AGENT_ID, { kind: "remove" }, "remove Grok Bot");
    expect(removed.ok && removed.personalAgents.accounts[0]?.roster?.agents).toEqual([]);
    const restored = await roster.change(KEY, AGENT_ID, { kind: "restore" }, "bring back Grok Bot");
    expect(
      restored.ok &&
        restored.personalAgents.accounts[0]?.roster?.agents.map((agent) => agent.status),
    ).toEqual(["signed_out"]);
  });

  it("says what the caller was doing when the relay is out of reach", async () => {
    const relay = fakeRelay();
    const { roster } = setup(relay);
    await roster.read(false);

    relay.offline = true;
    const result = await roster.change(
      KEY,
      AGENT_ID,
      { kind: "reach", reach: [], revision: 0 },
      "remove Garden club from Sprout's reach",
    );
    expect(result).toEqual({
      ok: false,
      error: "dohc could not remove Garden club from Sprout's reach. Check your connection.",
    });
  });

  it("asks for a reach saved from an older roster to be checked again, and reads the roster again", async () => {
    const relay = fakeRelay();
    const { roster } = setup(relay);
    await roster.read(false);
    relay.revision += 1;
    relay.requests.length = 0;

    const reach = [{ workspaceId: "ws-1", level: "edit" as const }];
    expect(
      await roster.change(
        KEY,
        AGENT_ID,
        { kind: "reach", reach, revision: 3 },
        "change what Grok Bot can reach",
      ),
    ).toEqual({ ok: false, error: "What Grok Bot can reach changed. Check it and try again." });
    expect(relay.bodies).toEqual([{ reach, revision: 3 }]);
    // The roster read again and kept the reach the relay holds.
    await vi.waitFor(() => expect(roster.view().accounts[0]?.roster?.revision).toBe(4));
    expect(roster.view().accounts[0]?.roster?.agents[0]?.reach).toEqual([
      { workspaceId: "ws-1", level: "view" },
    ]);
  });

  it("ends the session when the relay refuses its token", async () => {
    const relay = fakeRelay();
    const { roster, unauthorized } = setup(relay);
    await roster.read(false);

    relay.refuse = 401;
    expect(await roster.change(KEY, AGENT_ID, { kind: "sign-out" }, "sign out Grok Bot")).toEqual({
      ok: false,
      error: "Your server session expired. Sign in again, then retry.",
    });
    expect(unauthorized).toHaveBeenCalledTimes(1);
  });

  it("changes nothing for an account that is not signed in", async () => {
    const relay = fakeRelay();
    const { roster } = setup(relay);

    expect(
      await roster.change(
        "https://server.test#https://relay.test#bo",
        AGENT_ID,
        { kind: "sign-out" },
        "sign out Grok Bot",
      ),
    ).toEqual({
      ok: false,
      error: "Sign in to the account this agent belongs to, then try again.",
    });
    expect(relay.requests).toEqual([]);
  });

  it("removes an active agent directly and falls back to sign-out then remove on an older relay", async () => {
    const relay = fakeRelay();
    const { roster } = setup(relay);
    await roster.read(false);
    relay.requests.length = 0;

    // Older relay rejects remove while active with 409 conflict.
    const originalFetch = relay.fetch;
    relay.fetch = async (input, init) => {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      if (path.endsWith("/remove") && relay.agents[0]?.status === "active") {
        relay.requests.push(`${req.method} ${path}`);
        return Response.json({ ok: false, error: "conflict" }, { status: 409 });
      }
      return originalFetch(input, init);
    };

    const result = await roster.change(KEY, AGENT_ID, { kind: "remove" }, "remove Grok Bot");
    expect(result.ok).toBe(true);
    expect(relay.requests).toEqual([
      `POST /sync/personal-agents/${AGENT_ID}/remove`,
      `POST /sync/personal-agents/${AGENT_ID}/sign-out`,
      `POST /sync/personal-agents/${AGENT_ID}/remove`,
    ]);
    expect(names(roster.view())).toEqual([]);
  });
});
