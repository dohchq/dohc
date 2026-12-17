import { describe, expect, it } from "vitest";
import { ShareHandoffStatus } from "./ipc/bridgeContract";

describe("share handoff status bridge", () => {
  it.each(["token"])("rejects the forbidden %s field from snapshots and events", (field) => {
    const raw = { status: "idle", [field]: "secret" };
    expect(ShareHandoffStatus.safeParse(raw).success).toBe(false);
    const acceptance = {
      status: "waiting-for-acceptance",
      statusId: "status-1",
      email: "current@dohc.test",
      [field]: "secret",
    };
    expect(ShareHandoffStatus.safeParse(acceptance).success).toBe(false);
  });
});
