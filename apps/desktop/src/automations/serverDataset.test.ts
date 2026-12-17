import { describe, expect, it } from "vitest";
import { AUTOMATION_SERVER_INSTALL_ID } from "@dohc/workspace-contracts/relay";
import { serverRunsOfAnswer } from "./serverDataset";

const server = {
  installId: AUTOMATION_SERVER_INSTALL_ID,
  kind: "server",
  label: "dohc server",
  lastSeenMs: 1,
};
const laptop = { installId: "install-laptop", kind: "computer", label: "Laptop", lastSeenMs: 1 };
const hostState = (
  installId: string | null,
  computers: unknown[],
  handoverFrom: string | null = null,
) => ({
  status: 200,
  body: {
    ok: true,
    host:
      installId === null
        ? null
        : { installId, generation: 3, handoverFrom, releasedThroughMs: null },
    computers,
  },
});

describe("what the server runs, from the owner's automation host read", () => {
  it("says the server runs everything only while it runs automations and Schedules run on names it", () => {
    expect(serverRunsOfAnswer(hostState(AUTOMATION_SERVER_INSTALL_ID, [server, laptop]))).toBe(
      "all",
    );
    expect(serverRunsOfAnswer(hostState("install-laptop", [server, laptop]))).toBe("no-schedules");
    expect(serverRunsOfAnswer(hostState(null, [server]))).toBe("no-schedules");
    // Still handing over to the server: the server has not started its schedules.
    expect(
      serverRunsOfAnswer(
        hostState(AUTOMATION_SERVER_INSTALL_ID, [server, laptop], "install-laptop"),
      ),
    ).toBe("no-schedules");
    // The relay lists the server only while it runs automations.
    expect(serverRunsOfAnswer(hostState(AUTOMATION_SERVER_INSTALL_ID, [laptop]))).toBe("off");
    expect(serverRunsOfAnswer({ status: 404, body: { ok: false } })).toBeNull();
    expect(
      serverRunsOfAnswer({
        status: 200,
        body: { ok: true, host: null, computers: [{ kind: "server" }] },
      }),
    ).toBeNull();
  });
});
