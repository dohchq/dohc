// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PersonalAgentsEvent } from "../ipc/bridgeContract";
import { deferred } from "../testing/deferred";
import {
  knownPersonalAgents,
  usePersonalAgents,
  type PersonalAgentsState,
} from "./usePersonalAgents";

const AGENT_ID = `p-${"a".repeat(26)}`;

function event(name: string): PersonalAgentsEvent {
  return {
    accounts: [
      {
        accountKey: "https://server.test#https://relay.test#ana",
        host: "relay.test",
        agentLinkOrigin: "https://relay.test",
        roster: {
          revision: 1,
          agents: [
            {
              agentId: AGENT_ID,
              name,
              hue: "teal",
              reportedProduct: null,
              reportedVersion: null,
              status: "active",
              createdAtMs: 1,
              signedInAtMs: 1,
              lastActionAtMs: null,
              reach: [{ workspaceId: "ws-a", level: "view" }],
            },
          ],
          workspaces: [{ workspaceId: "ws-a", name: "Trip", role: "owner" }],
        },
        failure: null,
      },
    ],
  };
}

function names(state: PersonalAgentsState): string[] | null {
  return knownPersonalAgents(state)?.map((agent) => agent.name) ?? null;
}

const readPersonalAgents = vi.fn(
  async (_payload: { refresh: boolean }): Promise<PersonalAgentsEvent> => ({ accounts: [] }),
);
const onPersonalAgents = vi.fn((_next: (event: PersonalAgentsEvent) => void) => () => {});

beforeEach(() => vi.stubGlobal("dohcDesktop", { readPersonalAgents, onPersonalAgents }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the personal agents a workspace reads", () => {
  it("drops a read that answers after the workspace changed", async () => {
    const slow = deferred<PersonalAgentsEvent>();
    const fresh = deferred<PersonalAgentsEvent>();
    readPersonalAgents.mockReturnValueOnce(slow.promise).mockReturnValueOnce(fresh.promise);
    const { result, rerender } = renderHook(
      ({ workspaceId }) => usePersonalAgents(workspaceId, false),
      { initialProps: { workspaceId: "ws-a" } },
    );
    rerender({ workspaceId: "ws-b" });
    expect(readPersonalAgents).toHaveBeenCalledTimes(2);
    expect(result.current.state).toEqual({ status: "loading" });

    await act(async () => slow.resolve(event("Grok Bot")));
    expect(result.current.state).toEqual({ status: "loading" });

    await act(async () => fresh.resolve(event("Iris")));
    expect(names(result.current.state)).toEqual(["Iris"]);
  });

  it("says a read failed, and reload reads the server again", async () => {
    readPersonalAgents.mockRejectedValueOnce(new Error("main went away"));
    const { result } = renderHook(() => usePersonalAgents("ws-a", false));
    await act(async () => {});
    expect(result.current.state).toEqual({ status: "failed" });

    readPersonalAgents.mockResolvedValueOnce(event("Iris"));
    await act(async () => result.current.reload());
    expect(readPersonalAgents).toHaveBeenLastCalledWith({ refresh: true });
    expect(names(result.current.state)).toEqual(["Iris"]);
  });
});
