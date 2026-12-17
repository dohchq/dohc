import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createNamedFrameChanges } from "./liveHostChanges";
import { parseNamedLiveConfig } from "./namedLiveConfig";
import { accountDeletionSteps, startRelay, type RelayServerWork } from "./relay";
import { selfHostLiveProfile } from "./selfHostLiveProfile";
import type { DeletionManifest } from "./storage/accountDeletion";
import { openSyncRelayStorage } from "./storage";

it("answers a named live ticket 503 through the relay's guard once its storage is unavailable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dohc-relay-"));
  const storage = openSyncRelayStorage(join(directory, "relay.sqlite"));
  try {
    const config = parseNamedLiveConfig(selfHostLiveProfile().namedLive);
    const relay = await startRelay({
      storage,
      accounts: { actor: () => Promise.reject(new Error("This test signs no one in.")) },
      linkKey: "relay-test-link-key-".repeat(2),
      exchangeKey: "relay-test-exchange-key-".repeat(2),
      shareWeb: { origin: "https://share.test" },
      live: { config, frameChanges: createNamedFrameChanges(config.maxListeners) },
    });
    try {
      const ask = async () =>
        (
          await fetch(`${relay.url}/sync/live/named-tickets`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          })
        ).status;
      expect(await ask()).toBe(404);
      storage.invalidate();
      expect(await ask()).toBe(503);
    } finally {
      await relay.close();
    }
  } finally {
    storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("deletes an account's runtime state in one order: the relay, share-web, server work, live hosts, datasets", async () => {
  const calls: string[] = [];
  const live = (name: string) => ({ deleteAccount: () => void calls.push(`live ${name}`) });
  const automations = {
    deleteAccount: () => void calls.push("automations: account"),
    deleteWorkspaces: async (ids: readonly string[]) =>
      void calls.push(`automations: ${ids.length} workspaces`),
  } as unknown as RelayServerWork["automations"];
  const steps = accountDeletionSteps({
    application: { deleteAccount: () => void calls.push("application") },
    liveRoutes: () => [live("named"), undefined, live("owner")],
    serverWork: () => ({ automations, automationsOn: true }),
    liveHosts: () => ({ deleteWorkspaces: async () => void calls.push("live hosts") }),
    datasetHost: { deleteWorkspaces: async () => void calls.push("datasets") },
    shareWeb: { origin: "https://share.test", url: "http://share-web.test" },
    exchangeKey: "relay-test-exchange-key-".repeat(2),
  });
  const manifest: DeletionManifest = {
    workspaces: Array.from({ length: 9 }, (_, index) => ({
      workspaceId: `workspace-${index}`,
      replicationEpoch: null,
      streamIdentity: null,
    })),
    shareIds: [],
    datasets: [],
    grantIds: [],
    publicationIds: [],
  };
  vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) => {
    const { workspaceIds } = JSON.parse(String(init.body)) as { workspaceIds: string[] };
    calls.push(`share-web: ${workspaceIds.length} workspaces`);
    return Response.json({ finished: true });
  });
  try {
    steps.invalidate("user", manifest);
    await steps.deleteRuntime("user", manifest);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(calls).toEqual([
    "application",
    "live named",
    "live owner",
    "automations: account",
    "share-web: 8 workspaces",
    "share-web: 1 workspaces",
    "automations: 9 workspaces",
    "live hosts",
    "datasets",
  ]);
});

it("serves account plans only with the plan key, and logs no user ID", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dohc-relay-"));
  const storage = openSyncRelayStorage(join(directory, "relay.sqlite"));
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  const key = "plan-key-".repeat(4);
  const start = (accountPlanKey?: string) =>
    startRelay({
      storage,
      accounts: {
        actor: () => Promise.reject(new Error("This test signs no one in.")),
        ...(accountPlanKey ? { accountPlanKey } : {}),
      },
    });
  try {
    for (const [configured, presented, status] of [
      [undefined, key, 404],
      [key, undefined, 404],
      [key, key, 200],
    ] as const) {
      const relay = await start(configured);
      try {
        const response = await fetch(`${relay.url}/internal/account-plans/secret-user-id`, {
          headers: presented ? { "x-dohc-account-plan-key": presented } : {},
        });
        expect(response.status).toBe(status);
      } finally {
        await relay.close();
      }
    }
    expect(lines.some((line) => line.includes("/internal/account-plans"))).toBe(true);
    expect(lines.join("\n")).not.toContain("secret-user-id");
  } finally {
    log.mockRestore();
    storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});
