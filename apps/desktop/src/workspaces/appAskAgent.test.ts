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
