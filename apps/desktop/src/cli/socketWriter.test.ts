import { UNNAMED_AGENT_ID } from "@dohc/workspace-contracts/engine";
import { describe, expect, it } from "vitest";
import type { ActiveAgentRun, AgentRunSlot } from "../agents/activeAgentRun";
import {
  admitWriter,
  changeAuthor,
  chatWriter,
  datasetAgent,
  editOrigin,
  liveAuthor,
  pressActor,
} from "./socketWriter";

const PERSON = "person-1";
const ROVER = {
  agentId: "rover",
  name: "Rover",
  handle: "rover",
  requesters: [],
  unattributedCounts: false,
};

function slot(run: Partial<ActiveAgentRun>, secret: string | null = null): AgentRunSlot {
  return {
    run: { agentId: "codex", onBehalfOf: PERSON, agentRunId: "run-1", depth: 0, ...run },
    secret,
  };
}

describe("admitWriter", () => {
  it("leaves a person outside any run as the person, and an edit as the unnamed agent's", () => {
    const writer = admitWriter({
      claim: "human",
      connected: undefined,
      run: undefined,
      slot: null,
      personId: PERSON,
    });
    expect(writer.actor).toBe("human");
    expect(changeAuthor(writer, "Sam")).toEqual({ kind: "local", label: "Sam" });
    expect(datasetAgent(writer)).toBeNull();
    expect(pressActor(writer)).toEqual({ kind: "human" });
    expect(chatWriter(writer, "Helper")).toEqual({
      via: "cli",
      actor: "human",
      agentName: "Helper",
    });
    expect(editOrigin(writer, "Helper")).toEqual({
      actorOriginId: UNNAMED_AGENT_ID,
      agentName: "Helper",
      attribution: { actorKind: "agent", onBehalfOf: PERSON, depth: 0 },
    });
  });

  it("makes a proven run its agent whatever it claims, naming the run except to stop", () => {
    const writer = admitWriter({
      claim: "human",
      connected: undefined,
      run: { agentId: "codex", runId: "run-1" },
      slot: slot({ dispatch: "run" }, "secret"),
      personId: PERSON,
    });
    expect(writer.actor).toBe("agent");
    expect(editOrigin(writer, "Helper")).toEqual({
      actorOriginId: "codex",
      attribution: { actorKind: "agent", onBehalfOf: PERSON, depth: 0, agentRunId: "run-1" },
    });
    expect(changeAuthor(writer, "Sam")).toEqual({
      kind: "agent",
      agentId: "codex",
      onBehalfOf: PERSON,
      depth: 0,
      agentRunId: "run-1",
    });
    expect(liveAuthor(writer, "Helper")).toEqual({
      kind: "agent",
      agentId: "codex",
      onBehalfOf: PERSON,
      depth: 0,
    });
    expect(chatWriter(writer, "Helper", { model: "m" })).toEqual({
      via: "cli",
      actor: "agent",
      agentId: "codex",
      reported: { model: "m" },
    });
  });

  it("keeps an agent you run as itself inside an automation's run, at the run's depth", () => {
    const writer = admitWriter({
      claim: "agent",
      connected: ROVER,
      run: undefined,
      slot: slot({ depth: 2 }),
      personId: PERSON,
    });
    expect(writer.agent).toEqual({
      kind: "connected",
      id: "rover",
      onBehalfOf: PERSON,
      depth: 2,
      runId: null,
    });
    expect(datasetAgent(writer)).toEqual({ depth: 2, agentId: "rover" });
    expect(pressActor(writer)).toEqual({ kind: "agent", originId: "rover", depth: 2 });
  });

  it("makes anyone writing during an automation's run the unnamed agent, naming the run", () => {
    const writer = admitWriter({
      claim: "human",
      connected: undefined,
      run: undefined,
      slot: slot({ depth: 1 }),
      personId: PERSON,
    });
    expect(writer.actor).toBe("agent");
    expect(writer.agent).toMatchObject({ kind: "unnamed", id: UNNAMED_AGENT_ID, runId: "run-1" });
    expect(datasetAgent(writer)).toEqual({ depth: 1 });
    expect(chatWriter(writer, "Helper")).toEqual({
      via: "cli",
      actor: "agent",
      agentName: "Helper",
    });
  });

  it("names no run for the runner's self-test", () => {
    const writer = admitWriter({
      claim: "agent",
      connected: undefined,
      run: { agentId: "codex", runId: null },
      slot: slot({ dispatch: "self-test" }, "secret"),
      personId: PERSON,
    });
    expect(writer.agent).toMatchObject({ kind: "run", id: "codex", runId: null });
  });
});
