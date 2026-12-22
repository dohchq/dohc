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

  it("makes a caller that carries a run's secret no live run proves an agent, naming no run", () => {
    const writer = admitWriter({
      claim: "human",
      connected: undefined,
      run: undefined,
      slot: null,
      personId: PERSON,
      runSecret: true,
    });
    expect(writer.actor).toBe("agent");
    expect(writer.agent).toMatchObject({ kind: "unnamed", runId: null, depth: 0 });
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

  it("keeps another agent writing during a Room's run out of that run", () => {
    const room = slot(
      { dispatch: "run", room: { wireId: "wire-1", folder: "canvas-1" } },
      "secret",
    );
    for (const claim of ["agent", "human"] as const) {
      const writer = admitWriter({
        claim,
        connected: undefined,
        run: undefined,
        slot: room,
        personId: PERSON,
      });
      expect(writer.actor).toBe(claim);
      expect(writer.agent).toMatchObject({ kind: "unnamed", id: UNNAMED_AGENT_ID, runId: null });
      expect(editOrigin(writer, "Helper")).toEqual({
        actorOriginId: UNNAMED_AGENT_ID,
        agentName: "Helper",
        attribution: { actorKind: "agent", onBehalfOf: PERSON, depth: 0 },
      });
    }
    // The Room's own agent proves its run and still names it.
    const own = admitWriter({
      claim: "agent",
      connected: undefined,
      run: { agentId: "codex", runId: "run-1" },
      slot: room,
      personId: PERSON,
    });
    expect(own.agent).toMatchObject({ kind: "run", id: "codex", runId: "run-1" });
  });
});
