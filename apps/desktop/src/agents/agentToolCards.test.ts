import { describe, expect, it } from "vitest";
import { PROFILE_TOOLS, profileTool, type ProfileTool } from "./agentToolCatalog";

const uuid = "0f8e3c3a-6b1e-4c55-9d1e-2a4b5c6d7e8f";
const ses = "ses_0123456789abcdefghijABCDEF";
const thread: Record<ProfileTool, string> = { claude: uuid, codex: uuid, opencode: ses };

// What each tool writes to its run log when it no longer has a resumed thread.
const missing: Record<ProfileTool, string> = {
  claude: `No conversation found with session ID: ${uuid}\n`,
  codex: `Error: thread/resume: thread/resume failed: no rollout found for thread id ${uuid} (code -32600)\n`,
  opencode: "Error: Session not found\n",
};

// The first event of a new thread's run, for the tools that name it themselves.
const started: Partial<Record<ProfileTool, string>> = {
  codex: `${JSON.stringify({ type: "thread.started", thread_id: uuid })}\n`,
  opencode: `${JSON.stringify({ type: "step_start", timestamp: 1, sessionID: ses, part: {} })}\n`,
};

describe("agent tool cards", () => {
  it.each(PROFILE_TOOLS)("%s hears only its own words for a missing thread", (tool) => {
    for (const writer of PROFILE_TOOLS)
      expect(profileTool(tool).threadMissing(missing[writer], thread[tool])).toBe(writer === tool);
  });

  it("hears OpenCode's words only for an OpenCode session", () => {
    expect(profileTool("opencode").threadMissing(missing.opencode, uuid)).toBe(false);
  });

  it("keeps an OpenCode session whose run said Session not found after it started", () => {
    expect(
      profileTool("opencode").threadMissing(`${started.opencode}Session not found\n`, ses),
    ).toBe(false);
  });

  it.each(PROFILE_TOOLS)("%s reads only its own first event for a new thread's id", (tool) => {
    const card = profileTool(tool);
    for (const writer of PROFILE_TOOLS) {
      const log = started[writer];
      if (log === undefined) continue;
      expect(card.namedThread?.(log) ?? null).toBe(writer === tool ? thread[tool] : null);
    }
  });
});
