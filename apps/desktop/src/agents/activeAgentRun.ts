/** Authorship while an agent holds a workspace's run slot. */
export interface ActiveAgentRun {
  agentId: string;
  onBehalfOf: string;
  agentRunId: string;
  depth: number;
  // Set when dohc dispatched the run. The runner self-test holds the slot to
  // check the runner starts; it is not agent work.
  dispatch?: AgentRunDispatch;
  /** Bound once from the dispatch thread. Never taken from tool arguments. */
  room?: { wireId: string; folder: string };
  threadId?: string;
}

export type AgentRunDispatch = "run" | "self-test";

// The run holding a workspace's run slot, with the secret dohc gave its
// process when dohc dispatched it, or null with no run.
export type AgentRunSlot = { readonly run: ActiveAgentRun; readonly secret: string | null } | null;
