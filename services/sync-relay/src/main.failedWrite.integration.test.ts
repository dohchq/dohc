import { once } from "node:events";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { initializeRelayDeployment } from "./relayDeployment";
import {
  loopbackListenDenied,
  relayProcessFixture,
  SHUTDOWN_EXIT_WAIT_MS,
  WORKSPACE_ID,
} from "./mainProcessTestSupport";

const { tempRoot, spawnRunningRelay, postJson } = relayProcessFixture();

describe.skipIf(loopbackListenDenied)("sync relay after a failed write", () => {
  it("refuses everything, exits, and serves the saved write after the next start", async () => {
    const root = await tempRoot("failed-write"),
      relayPath = join(root, "data", "relay.sqlite"),
      continuityDirectory = join(root, "continuity"),
      configPath = join(root, "config", "deployment.json");
    initializeRelayDeployment({
      configPath,
      relayPath,
      continuityDirectory,
    });
    const environment = {
      SYNC_RELAY_DB_PATH: undefined,
      DOHC_RELAY_DEPLOYMENT_CONFIG: configPath,
      SYNC_RELAY_TEST_RESTART_CHECK_MS: "2000",
    };
    const failed = await spawnRunningRelay(relayPath, environment);
    const exited = once(failed.child, "close");
    // Another writer on the continuity record fails the confirmation that follows a commit.
    const blocker = new DatabaseSync(join(continuityDirectory, "continuity.sqlite"), {
      timeout: 5_000,
    });
    try {
      blocker.exec("BEGIN IMMEDIATE");
      const write = await postJson(failed.baseUrl, "/sync/workspaces", {
        workspaceId: WORKSPACE_ID,
      });
      expect(write.status).toBe(503);
    } finally {
      blocker.close();
    }
    expect((await fetch(`${failed.baseUrl}/ready`)).status).toBe(503);
    expect(await exited).toEqual([1, null]);
    expect(failed.stderr()).toContain("Exiting so the relay can restart");

    const next = await spawnRunningRelay(relayPath, environment);
    expect((await fetch(`${next.baseUrl}/ready`)).status).toBe(200);
    const again = await postJson(next.baseUrl, "/sync/workspaces", { workspaceId: WORKSPACE_ID });
    expect(again.status).toBe(200);
    // The first relay told its caller that this write failed, and it was saved.
    expect(await again.json()).toMatchObject({ created: false });

    const stopped = once(next.child, "close", {
      signal: AbortSignal.timeout(SHUTDOWN_EXIT_WAIT_MS),
    });
    next.child.send("SIGTERM");
    expect(await stopped).toEqual([0, null]);
    expect(next.stderr()).not.toContain("Exiting so the relay can restart");
  });
});
