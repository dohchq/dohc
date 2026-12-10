import { afterEach, describe, expect, it } from "vitest";
import { TokenBucketLimiter } from "@dohc/service-http";
import {
  AUTOMATION_HOST_MAX_BODY_BYTES,
  AUTOMATION_HOST_RELEASE_MAX_BODY_BYTES,
  AUTOMATION_SERVER_MAX_WORKSPACES,
  type RelayAutomationHostState,
} from "@dohc/workspace-contracts/relay";
import { automationHostMaxBodyBytes } from "./automationHostRoutes";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import {
  claimWorkspace,
  closeTestStorage,
  closeTestStorages,
  countRows,
  createShare,
  inspectDatabase,
  jsonBody,
  reopenTestStorage,
  request,
  storagePath,
  testHandler,
  testStorage,
  type HandlerOverrides,
} from "./testing";

afterEach(closeTestStorages);

const WORKSPACE = "workspace-trip";
const BASE = `/sync/${WORKSPACE}/automation-host`;

let clock = 10_000;

// The reach verdicts of the computer handing over, which the relay keeps unread.
const REACH = {
  verdicts: [{ automationId: "collection:Trip#task", step: "0", verdict: "stopped" }],
};

const GROUPS = {
  floorMs: 1,
  automations: [
    {
      automationId: "collection:Trip#task",
      sinceMs: 1,
      decided: [{ messageId: "m1", createdAtMs: 2 }],
    },
  ],
};

async function relay(
  overrides: HandlerOverrides = {},
): Promise<{ h: SyncRelayHandler; storage: SyncRelayStorage }> {
  clock = 10_000;
  const storage = await testStorage();
  const h = testHandler(storage, { nowMs: () => clock, ...overrides });
  await claimWorkspace(h, "owner", WORKSPACE);
  return { h, storage };
}

async function send(
  h: SyncRelayHandler,
  action: string,
  body: Record<string, unknown>,
  userId = "owner",
): Promise<Response> {
  return h(request(userId, `${BASE}/${action}`, jsonBody(body)));
}

async function state(response: Response): Promise<RelayAutomationHostState> {
  expect(response.status, await response.clone().text()).toBe(200);
  const { ok, ...rest } = (await response.json()) as RelayAutomationHostState & { ok: true };
  expect(ok).toBe(true);
  return rest;
}

async function checkIn(h: SyncRelayHandler, installId: string, claim = false, label = installId) {
  return state(await send(h, "check-in", { installId, label, claim }));
}

async function read(h: SyncRelayHandler): Promise<RelayAutomationHostState> {
  return state(await h(request("owner", BASE)));
}

describe("automation hosts", () => {
  it("lets the owner's first computer to save an automation claim the host", async () => {
    const { h } = await relay();
    expect(await read(h)).toEqual({ host: null, computers: [] });

    clock = 11_000;
    expect((await checkIn(h, "laptop")).host).toBeNull();
    clock = 12_000;
    const claimed = await checkIn(h, "desktop", true, "Ice's desktop");
    expect(claimed.host).toEqual({
      installId: "desktop",
      generation: 1,
      handoverFrom: null,
      releasedThroughMs: null,
    });
    expect(claimed.computers).toEqual([
      { installId: "desktop", kind: "computer", label: "Ice's desktop", lastSeenMs: 12_000 },
      { installId: "laptop", kind: "computer", label: "laptop", lastSeenMs: 11_000 },
    ]);

    clock = 13_000;
    const again = await checkIn(h, "laptop", true, "Ice's laptop");
    expect(again.host).toEqual(claimed.host);
    expect(again.computers[0]).toEqual({
      installId: "laptop",
      kind: "computer",
      label: "Ice's laptop",
      lastSeenMs: 13_000,
    });
  });

  it("answers nobody but the owner, and never a browser cookie", async () => {
    const { h } = await relay();
    await createShare(h, "owner", WORKSPACE, {
      paths: ["trip"],
      recipientUserId: "ana",
      access: "edit",
    });
    await checkIn(h, "desktop", true);
    for (const userId of ["ana", "stranger"]) {
      expect((await h(request(userId, BASE))).status).toBe(404);
      for (const [action, body] of [
        ["check-in", { installId: "ana-laptop", label: "Ana", claim: true }],
        ["choose", { installId: "desktop", generation: 1 }],
        [
          "release",
          {
            installId: "desktop",
            generation: 1,
            releasedThroughMs: 1,
            groups: GROUPS,
            groupsWatched: 9,
            reach: REACH,
          },
        ],
        ["take-over", { generation: 1 }],
      ] as const) {
        expect((await send(h, action, body, userId)).status, `${userId} ${action}`).toBe(404);
      }
      expect((await send(h, "check-in", { installId: "" }, userId)).status, "before the body").toBe(
        404,
      );
    }
    const withCookie = request("owner", BASE, { headers: { cookie: "session=owner" } });
    expect((await h(withCookie)).status).toBe(404);
    expect((await read(h)).computers.map((computer) => computer.installId)).toEqual(["desktop"]);
  });

  it("hands over when the old computer releases, and the new one starts after it", async () => {
    const { h } = await relay();
    await checkIn(h, "desktop", true);
    await checkIn(h, "laptop");

    const chosen = await state(await send(h, "choose", { installId: "laptop", generation: 1 }));
    expect(chosen.host).toEqual({
      installId: "laptop",
      generation: 2,
      handoverFrom: "desktop",
      releasedThroughMs: null,
    });
    expect((await send(h, "choose", { installId: "laptop", generation: 1 })).status, "stale").toBe(
      409,
    );
    expect(
      (
        await send(h, "release", {
          installId: "laptop",
          generation: 2,
          releasedThroughMs: 5,
          groups: GROUPS,
          groupsWatched: 9,
          reach: REACH,
        })
      ).status,
      "only the computer handing over releases",
    ).toBe(409);
    expect(
      (
        await send(h, "release", {
          installId: "desktop",
          generation: 1,
          releasedThroughMs: 5,
          groups: GROUPS,
          groupsWatched: 9,
          reach: REACH,
        })
      ).status,
      "a release names the generation it read",
    ).toBe(409);

    const released = await state(
      await send(h, "release", {
        installId: "desktop",
        generation: 2,
        releasedThroughMs: 9_000,
        groups: GROUPS,
        groupsWatched: 9,
        reach: REACH,
      }),
    );
    expect(released.host).toEqual({
      installId: "laptop",
      generation: 3,
      handoverFrom: null,
      releasedThroughMs: 9_000,
    });
    expect((await send(h, "take-over", { generation: 3 })).status, "nothing to take over").toBe(
      409,
    );
  });

  it("lets the owner take over without a release", async () => {
    const { h } = await relay();
    await checkIn(h, "desktop", true);
    await checkIn(h, "laptop");
    await send(h, "choose", { installId: "laptop", generation: 1 });
    const taken = await state(await send(h, "take-over", { generation: 2 }));
    expect(taken.host).toEqual({
      installId: "laptop",
      generation: 3,
      handoverFrom: null,
      releasedThroughMs: null,
    });
    expect(
      (
        await send(h, "release", {
          installId: "desktop",
          generation: 3,
          releasedThroughMs: 1,
          groups: GROUPS,
          groupsWatched: 9,
          reach: REACH,
        })
      ).status,
      "a late release after a take-over changes nothing",
    ).toBe(409);
  });

  it("limits each owner's changes and refuses a large body", async () => {
    const { h } = await relay({ automationHostRateLimiter: new TokenBucketLimiter(2, 0.001, 10) });
    await checkIn(h, "desktop");
    await checkIn(h, "laptop");
    const limited = await send(h, "check-in", {
      installId: "studio",
      label: "Studio",
      claim: false,
    });
    expect(limited.status).toBe(429);
    expect(await read(h), "a read is not a change").toMatchObject({ host: null });

    const { h: fresh } = await relay();
    const large = await send(fresh, "check-in", {
      installId: "desktop",
      label: "Desktop",
      claim: false,
      padding: "x".repeat(AUTOMATION_HOST_MAX_BODY_BYTES),
    });
    expect(large.status).toBe(413);

    // A release carries the Group handover, so it takes more.
    await checkIn(fresh, "laptop");
    await send(fresh, "check-in", { installId: "desktop", label: "Desktop", claim: true });
    await send(fresh, "choose", { installId: "laptop", generation: 1 });
    const release = (padding: number) =>
      send(fresh, "release", {
        installId: "desktop",
        generation: 2,
        releasedThroughMs: 1,
        groups: { ...GROUPS, padding: "x".repeat(padding) },
        groupsWatched: 1,
        reach: REACH,
      });
    expect((await release(AUTOMATION_HOST_RELEASE_MAX_BODY_BYTES)).status).toBe(413);
    expect((await release(AUTOMATION_HOST_MAX_BODY_BYTES)).status).toBe(200);
    expect(automationHostMaxBodyBytes(`${BASE}/release`)).toBe(
      AUTOMATION_HOST_RELEASE_MAX_BODY_BYTES,
    );
    expect(automationHostMaxBodyBytes(`${BASE}/check-in`)).toBe(AUTOMATION_HOST_MAX_BODY_BYTES);
    expect(automationHostMaxBodyBytes(`/sync/${WORKSPACE}/live-host`)).toBeNull();
  });

  it("keeps the host across a restart and goes with its workspace", async () => {
    const { h, storage } = await relay();
    await checkIn(h, "desktop", true);
    const dbPath = storagePath(storage);
    closeTestStorage(storage);
    const reopened = reopenTestStorage(dbPath);
    expect((await read(testHandler(reopened))).host?.installId).toBe("desktop");
    closeTestStorage(reopened);

    const db = inspectDatabase(dbPath, { foreignKeys: true });
    db.prepare("DELETE FROM sync_relay_workspaces WHERE workspace_id = ?").run(WORKSPACE);
    db.close();
    expect(countRows(dbPath, "sync_relay_automation_hosts")).toBe(0);
    expect(countRows(dbPath, "sync_relay_automation_computers")).toBe(0);
    expect(countRows(dbPath, "sync_relay_automation_group_handovers")).toBe(0);
    expect(countRows(dbPath, "sync_relay_automation_host_placements")).toBe(0);

    const damaged = inspectDatabase(dbPath);
    damaged.exec("DROP TABLE sync_relay_automation_computers");
    damaged.close();
    expect(() => reopenTestStorage(dbPath)).toThrow("automation host schema is missing or damaged");
  });
});

describe("a server that runs automations", () => {
  const SERVER = { label: "My dohc server" };

  async function relays(): Promise<{
    off: SyncRelayHandler;
    on: SyncRelayHandler;
    storage: SyncRelayStorage;
  }> {
    const { h: off, storage } = await relay();
    return {
      off,
      on: testHandler(storage, { nowMs: () => clock, automationServer: SERVER }),
      storage,
    };
  }

  // Fills the server with other workspaces, as far as its limit: each one
  // hosted there, or with `handingOver`, being handed to it.
  function fillServer(storage: SyncRelayStorage, handingOver = false) {
    // Other workspaces' rows, standing in for a full server, need no workspace rows.
    const db = inspectDatabase(storagePath(storage));
    db.exec("PRAGMA foreign_keys = OFF");
    const insert = db.prepare(
      handingOver
        ? "INSERT INTO sync_relay_automation_hosts (workspace_id, install_id, generation, handover_from) VALUES (?, 'x', 1, 'server')"
        : "INSERT INTO sync_relay_automation_hosts (workspace_id, install_id, generation) VALUES (?, 'server', 1)",
    );
    for (let index = 0; index < AUTOMATION_SERVER_MAX_WORKSPACES; index++)
      insert.run(`other-${index}`);
    return {
      makeRoom() {
        db.prepare("DELETE FROM sync_relay_automation_hosts WHERE workspace_id = 'other-0'").run();
        db.close();
      },
    };
  }

  it("records a first claim on the server and lists it first", async () => {
    const { on } = await relays();
    clock = 12_000;
    const claimed = await checkIn(on, "desktop", true, "Ice's desktop");
    expect(claimed.host).toEqual({
      installId: "server",
      generation: 1,
      handoverFrom: null,
      releasedThroughMs: null,
    });
    expect(claimed.computers).toEqual([
      { installId: "server", kind: "server", label: "My dohc server", lastSeenMs: 12_000 },
      { installId: "desktop", kind: "computer", label: "Ice's desktop", lastSeenMs: 12_000 },
    ]);
  });

  it("never takes the server's install id from a computer", async () => {
    const { off, on } = await relays();
    for (const h of [off, on]) {
      expect(
        (await send(h, "check-in", { installId: "server", label: "Fake", claim: true })).status,
      ).toBe(400);
      expect(
        (
          await send(h, "release", {
            installId: "server",
            generation: 0,
            releasedThroughMs: 1,
            groups: GROUPS,
            groupsWatched: 0,
            reach: REACH,
          })
        ).status,
      ).toBe(400);
      const presses = `/sync/${WORKSPACE}/automation-presses`;
      expect((await h(request("owner", `${presses}?installId=server`))).status).toBe(400);
      for (const [action, body] of [
        ["accept", { generation: 1, hostPressIds: ["press-1"] }],
        ["settle", { hostPressId: "press-1", outcome: "done", error: null }],
      ] as const) {
        const answer = await h(
          request("owner", `${presses}/${action}`, jsonBody({ installId: "server", ...body })),
        );
        expect(answer.status, action).toBe(400);
        expect(await answer.text(), action).toContain("reserved for the server");
      }
    }
    expect((await send(off, "choose", { installId: "server", generation: 0 })).status).toBe(400);
    expect((await read(on)).host).toBeNull();
  });

  it("lets the owner choose the server, and stops at the server's limit", async () => {
    const { off, on, storage } = await relays();
    await checkIn(off, "desktop", true);
    const server = fillServer(storage);
    const full = await send(on, "choose", { installId: "server", generation: 1 });
    expect(full.status).toBe(400);
    expect(await full.text()).toContain("as many workspaces as it can");
    server.makeRoom();
    const chosen = await state(await send(on, "choose", { installId: "server", generation: 1 }));
    expect(chosen.host).toEqual({
      installId: "server",
      generation: 2,
      handoverFrom: "desktop",
      releasedThroughMs: null,
    });
  });

  describe("once it stops running automations", () => {
    it("starts the next computer after the relay's now, which the server never ran past", async () => {
      const { off, on } = await relays();
      await checkIn(off, "desktop", true);
      await checkIn(on, "desktop");
      await state(
        await send(on, "release", {
          installId: "desktop",
          generation: 2,
          releasedThroughMs: 9_000,
          groups: GROUPS,
          groupsWatched: 1,
          reach: REACH,
        }),
      );
      // The server ran on after 9,000, in this process, until at most now.
      clock = 20_000;
      const moved = await checkIn(off, "laptop", true);
      expect(moved.host).toEqual({
        installId: "laptop",
        generation: 4,
        handoverFrom: null,
        releasedThroughMs: 20_000,
      });

      await checkIn(on, "laptop");
      await state(
        await send(on, "release", {
          installId: "laptop",
          generation: 5,
          releasedThroughMs: 25_000,
          groups: GROUPS,
          groupsWatched: 4,
          reach: REACH,
        }),
      );
      clock = 15_000;
      const again = await checkIn(off, "laptop", true);
      expect(again.host).toEqual({
        installId: "laptop",
        generation: 7,
        handoverFrom: null,
        releasedThroughMs: 25_000,
      });
    });
  });
});
