import { access } from "node:fs/promises";
import {
  accountDeletionKey,
  ACCOUNT_DELETION_PATH,
  ACCOUNT_DELETION_KEY_HEADER,
} from "@dohc/security-contract/account-deletion";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { realDaemonReaderConfig } from "../../../apps/desktop/src/testing/realDaemonWorkspaceSessions";
import { initializeRelayDeployment } from "./relayDeployment";
import {
  FORMAT_TWO_NOTES_HEADER,
  RELAY_API_VERSION_HEADER,
} from "@dohc/workspace-contracts/relay-values";
import { RELAY_API_VERSIONS } from "./apiVersion";
import { AUTOMATION_REPLICA_BEARER_PREFIX } from "./automationReplicaCredential";
import { relayProcessFixture, projectionEngine, productionEnv } from "./mainProcessTestSupport";

const { tempRoot, spawnRunningRelay, spawnRelayExpectExit } = relayProcessFixture();

describe("sync relay startup guards", () => {
  it.each(["short"])(
    "does not mount account deletion with test auth and a short secret: %s",
    async (secret) => {
      const root = await tempRoot("deletion-short-secret");
      const relay = await spawnRunningRelay(join(root, "relay.sqlite"), {
        BETTER_AUTH_SECRET: secret,
      });
      const response = await fetch(relay.baseUrl + ACCOUNT_DELETION_PATH, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [ACCOUNT_DELETION_KEY_HEADER]: accountDeletionKey(secret),
        },
        body: JSON.stringify({
          operation: "purge",
          userId: "person",
          email: "person@example.test",
        }),
      });
      expect(response.status).toBe(404);
    },
  );

  it("starts an empty self-host deployment with supported live defaults and reports readiness", async () => {
    const root = await tempRoot("self-host-ready"),
      configPath = join(root, "deployment.json"),
      relayPath = join(root, "relay", "relay.sqlite");
    initializeRelayDeployment({
      configPath,
      relayPath,
      continuityDirectory: join(root, "continuity"),
    });
    const relay = await spawnRunningRelay(relayPath, {
      DOHC_SELF_HOST_LIVE: "1",
      SYNC_RELAY_DB_PATH: undefined,
      DOHC_RELAY_DEPLOYMENT_CONFIG: configPath,
      DOHC_RELAY_SERVICE_HOST_ROOT: root,
      DOHC_RELAY_ENGINE_EXECUTABLE: projectionEngine.require(),
      DOHC_RELAY_ALLOW_UNISOLATED_PROJECTION: "1",
      DOHC_RELAY_PUBLIC_ORIGIN: "https://relay.example.test",
      DOHC_RELAY_SHARE_WEB_ORIGIN: "https://share.example.test",
      DOHC_RELAY_SHARE_WEB_URL: "http://share-web:1790",
      DOHC_RELAY_NAMED_LIVE_HOSTS: "relay.example.test",
      DOHC_RELAY_EXCHANGE_KEY: "x".repeat(32),
      DOHC_RELAY_LINK_KEY: "y".repeat(32),
      DOHC_ENGINE_READER_CONFIG: realDaemonReaderConfig(),
    });
    expect(relay.stderr()).toContain("WARNING: DOHC_RELAY_ALLOW_UNISOLATED_PROJECTION=1");
    // The empty deployment must complete its engine handshake and first pass.
    await vi.waitFor(
      async () => {
        const response = await fetch(`${relay.baseUrl}/ready`);
        expect(response.status, `relay stayed unready\nstderr:\n${relay.stderr()}`).toBe(200);
        expect(await response.json()).toEqual({
          ok: true,
          service: "sync-relay",
          selfHostedLive: true,
          apiVersions: RELAY_API_VERSIONS,
          engineApiMin: 1,
          automations: "on",
        });
      },
      { timeout: 10_000 },
    );
    expect((await fetch(`${relay.baseUrl}/sync/workspace/live-host`)).status).toBe(404);
  });

  it.each(["production"])(
    "refuses the projection development flag outside development/test: %s",
    async (nodeEnv) => {
      for (const flag of ["1"]) {
        const root = await tempRoot("projection-production-opt-in");
        const configPath = join(root, "deployment.json"),
          relayPath = join(root, "relay", "relay.sqlite");
        initializeRelayDeployment({
          configPath,
          relayPath,
          continuityDirectory: join(root, "continuity"),
        });
        const { code, stderr } = await spawnRelayExpectExit(
          {
            ...productionEnv,
            NODE_ENV: nodeEnv,
            SYNC_RELAY_DB_PATH: undefined,
            DOHC_RELAY_DEPLOYMENT_CONFIG: configPath,
            DOHC_RELAY_ENGINE_EXECUTABLE: process.execPath,
            DOHC_RELAY_ALLOW_UNISOLATED_PROJECTION: flag,
          },
          { projectionHandshake: true },
        );
        expect(code).toBe(1);
        expect(stderr).toContain(
          "DOHC_RELAY_ALLOW_UNISOLATED_PROJECTION is allowed only in development/test.",
        );
        const database = new DatabaseSync(relayPath, { readOnly: true });
        try {
          expect(
            database
              .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
              .all(),
          ).toEqual([{ name: "sync_relay_continuity" }]);
        } finally {
          database.close();
        }
      }
    },
  );

  it.each(["true", "", "OFF"])(
    "refuses an invalid invite-link sign-up setting before opening storage: %j",
    async (value) => {
      const dbPath = join(await tempRoot("invalid-invite-link-sign-up"), "relay.sqlite");
      const { code, stderr } = await spawnRelayExpectExit({
        NODE_ENV: "test",
        SYNC_RELAY_TEST_AUTH: "1",
        SYNC_RELAY_PORT: "0",
        SYNC_RELAY_DB_PATH: dbPath,
        DOHC_INVITE_LINK_SIGN_UP: value,
      });
      expect(code).toBe(1);
      expect(stderr).toContain("DOHC_INVITE_LINK_SIGN_UP must be on or off.");
      await expect(access(dbPath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.each(["", "0", "3", "two"])(
    "refuses an invalid engine API minimum before opening storage: %j",
    async (value) => {
      const dbPath = join(await tempRoot("invalid-engine-api-min"), "relay.sqlite");
      const { code, stderr } = await spawnRelayExpectExit({
        NODE_ENV: "test",
        SYNC_RELAY_TEST_AUTH: "1",
        SYNC_RELAY_PORT: "0",
        SYNC_RELAY_DB_PATH: dbPath,
        DOHC_RELAY_ENGINE_API_MIN: value,
      });
      expect(code).toBe(1);
      expect(stderr).toContain("DOHC_RELAY_ENGINE_API_MIN must be a whole number from 1 to 2.");
      await expect(access(dbPath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("reports the engine API minimum and refuses older engines only on the engine routes", async () => {
    const relay = await spawnRunningRelay(join(await tempRoot("engine-api-min"), "relay.sqlite"), {
      DOHC_RELAY_ENGINE_API_MIN: "2",
    });
    const ready = await fetch(`${relay.baseUrl}/ready`);
    expect(await ready.json()).toMatchObject({ apiVersions: RELAY_API_VERSIONS, engineApiMin: 2 });
    const codeFor = async (path: string, version?: string, authorization?: string) =>
      (
        (await (
          await fetch(relay.baseUrl + path, {
            headers: {
              ...(version === undefined ? {} : { [RELAY_API_VERSION_HEADER]: version }),
              ...(authorization === undefined ? {} : { authorization }),
            },
          })
        ).json()) as { code?: string }
      ).code ?? "";
    expect(await codeFor("/sync/ws-a/log", "1")).toBe("api_version_too_old");
    const replica = await fetch(`${relay.baseUrl}/sync/ws-a/log`, {
      headers: {
        [RELAY_API_VERSION_HEADER]: "1",
        authorization: `Bearer ${AUTOMATION_REPLICA_BEARER_PREFIX}${"a".repeat(43)}`,
      },
    });
    expect(replica.status).toBe(404);
    expect(((await replica.json()) as { code?: string }).code ?? "").not.toMatch(/^api_version/);
    expect(await codeFor("/sync/ws-a/log", "2")).not.toMatch(/^api_version/);
    expect(await codeFor("/sync/account/sessions")).not.toMatch(/^api_version/);
  });

  it.each([
    [{ DOHC_RELAY_ENGINE_API_MIN: "2", DOHC_RELAY_BODY_SEQUENCE_NOTES: "1" }, "1"],
    [{ DOHC_RELAY_ENGINE_API_MIN: "2" }, null],
    [{ DOHC_RELAY_BODY_SEQUENCE_NOTES: "1" }, null],
  ])(
    "vouches for format-2 notes only when it requires version 2 and admits them: %o",
    async (env, vouches) => {
      const relay = await spawnRunningRelay(
        join(await tempRoot("format-two-notes"), "relay.sqlite"),
        env,
      );
      const answer = await fetch(`${relay.baseUrl}/sync/ws-a/log`, {
        headers: { [RELAY_API_VERSION_HEADER]: "2" },
      });
      expect(answer.headers.get(FORMAT_TWO_NOTES_HEADER)).toBe(vouches);
    },
  );

  it.each([
    {
      executable: process.execPath,
      reason:
        process.platform === "linux"
          ? "Projection engine did not pass startup probes:"
          : "Document projection requires Linux memory isolation",
    },
  ])(
    "refuses production projection startup for $executable: $reason",
    async ({ executable, reason }) => {
      const root = await tempRoot("projection-startup");
      const configPath = join(root, "deployment.json"),
        relayPath = join(root, "relay", "relay.sqlite");
      initializeRelayDeployment({
        configPath,
        relayPath,
        continuityDirectory: join(root, "continuity"),
      });
      const { code, stderr } = await spawnRelayExpectExit({
        ...productionEnv,
        SYNC_RELAY_DB_PATH: undefined,
        DOHC_RELAY_DEPLOYMENT_CONFIG: configPath,
        DOHC_RELAY_ENGINE_EXECUTABLE: executable,
      });
      expect(code).toBe(1);
      expect(stderr).toContain(reason);
    },
  );

  it("refuses an unreadable device delivery configuration without naming its path", async () => {
    const root = await tempRoot("device-delivery-startup");
    const configPath = join(root, "deployment.json");
    initializeRelayDeployment({
      configPath,
      relayPath: join(root, "relay", "relay.sqlite"),
      continuityDirectory: join(root, "continuity"),
    });
    const limits = {
      maxConnections: 8,
      maxHeaderBytes: 8192,
      maxCredentialBytes: 4096,
      maxPayloadBytes: 4096,
      maxPendingBytes: 8192,
      maxFragments: 8,
      maxBufferedChunks: 8,
      handshakeTimeoutMs: 20_000,
      heartbeatIntervalMs: 100,
      heartbeatTimeoutMs: 10_000,
      closeTimeoutMs: 100,
    };
    const { code, stderr } = await spawnRelayExpectExit({
      SYNC_RELAY_TEST_AUTH: "1",
      SYNC_RELAY_DB_PATH: undefined,
      DOHC_RELAY_DEPLOYMENT_CONFIG: configPath,
      DOHC_DEVICE_CONTROL_LIMITS: JSON.stringify(limits),
      DOHC_RELAY_DEVICE_DELIVERY_CONFIG: join(root, "private-plan", "delivery.json"),
    });
    expect(code).toBe(1);
    expect(stderr).toContain("FATAL: Invalid device control configuration.");
    expect(stderr).not.toContain("private-plan");
  });
});
