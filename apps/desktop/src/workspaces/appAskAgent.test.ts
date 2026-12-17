import { expect, it, vi } from "vitest";
import { testAgent } from "../testing/agentSettings";
import { askAgentFromApp } from "./appAskAgent";

it("sends to the first agent dohc can run, and checks without sending", async () => {
  const send = vi.fn(async () => "channel-1");
  const agents = {
    off: testAgent({ name: "Off", enabled: false }),
    on: testAgent({ name: "On" }),
  };
  expect(await askAgentFromApp({ agents }, undefined, send)).toEqual({ kind: "ready" });
  expect(send).not.toHaveBeenCalled();
  expect(await askAgentFromApp({ agents }, "Tock is stuck.", send)).toEqual({
    kind: "sent",
    channelId: "channel-1",
  });
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: "on" }),
    "Tock is stuck.",
  );
});

it("prefers the selected canvas Room agent when runnable, offers setup when off, and falls back when absent", async () => {
  const send = vi.fn(async (agent: { id: string }) => `channel-${agent.id}`);
  const agents = {
    first: testAgent({ name: "First" }),
    second: testAgent({ name: "Second" }),
    disabled: testAgent({ name: "Disabled", enabled: false }),
  };
  expect(await askAgentFromApp({ agents }, "Check inventory.", send, "second")).toEqual({
    kind: "sent",
    channelId: "channel-second",
  });
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: "second" }),
    "Check inventory.",
  );

  // Disabled preferred agent opens its own setup page instead of silently falling back to another agent.
  send.mockClear();
  expect(await askAgentFromApp({ agents }, undefined, send, "disabled")).toEqual({
    kind: "setup",
    agentId: "disabled",
  });
  expect(await askAgentFromApp({ agents }, "Check inventory.", send, "disabled")).toEqual({
    kind: "setup",
    agentId: "disabled",
  });
  expect(send).not.toHaveBeenCalled();

  // Deleted or unknown preferred agent falls back to the first runnable agent.
  expect(await askAgentFromApp({ agents }, "Check inventory.", send, "removed")).toEqual({
    kind: "sent",
    channelId: "channel-first",
  });
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: "first" }),
    "Check inventory.",
  );
});
