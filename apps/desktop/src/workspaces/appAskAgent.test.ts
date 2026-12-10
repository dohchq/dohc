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

it("asks for setup with no agent dohc can run, at the one that is off or at Add agent", async () => {
  const send = vi.fn(async () => "channel-1");
  const { launch: _launch, ...terminal } = testAgent({ name: "Terminal" });
  const off = { off: testAgent({ name: "Off", enabled: false }) };
  for (const text of [undefined, "Tock is stuck."]) {
    expect(await askAgentFromApp({ agents: off }, text, send)).toEqual({
      kind: "setup",
      agentId: "off",
    });
    expect(await askAgentFromApp({ agents: { terminal } }, text, send)).toEqual({ kind: "setup" });
    expect(await askAgentFromApp({ agents: {} }, text, send)).toEqual({ kind: "setup" });
  }
  expect(send).not.toHaveBeenCalled();
});
