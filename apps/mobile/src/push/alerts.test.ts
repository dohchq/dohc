import {
  DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
  type PushNotificationPreferences,
} from "@dohc/workspace-contracts/push-subscriptions";
import { describe, expect, it, vi } from "vitest";
import type { SignIn } from "../server/account";
import { createServerClient } from "../server/client";
import { createOpenWorkspace } from "../server/openWorkspace";
import { pendingSignOuts, readRegistration, saveRegistration } from "../server/pushRegistration";
import { keptDisk, type KeptDisk } from "../server/testKeptDisk";
import { deferred, testServer, type Answer } from "../server/testServer";
import { createReadCache } from "../server/workspaceData";
import { createWorkspaceList } from "../server/workspaceList";
import {
  alertsSummary,
  alertTarget,
  createAlerts,
  nextAlertsBoundaryMs,
  openTap,
  tapData,
  type NativeAlerts,
  type Permission,
} from "./alerts";

const TOKEN = "ab".repeat(32);
const PATH = "/sync/push/devices";
const PREFS_PATH = "/sync/push/devices/preferences";
const OWNER = { origin: "https://dohc.example.com", userId: "u-1" };
const off = { status: 200, body: { ok: true, available: true, enabled: false, generation: null } };
const on = (generation: number) => ({
  status: 200,
  body: { ok: true, available: true, enabled: true, generation },
});
const prefsAnswer = (
  preferences: PushNotificationPreferences = DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
  serverNowMs = Date.now(),
) => ({
  status: 200,
  body: { ok: true, available: true, preferences, serverNowMs },
});

function fakeNative(initial: Permission = "undetermined") {
  let permission = initial;
  let token = TOKEN;
  let fetches = 0;
  let asking: Promise<void> = Promise.resolve();
  const asked: Permission[] = [];
  const tokenListeners = new Set<(token: string) => void>();
  const announce = () => {
    for (const listener of tokenListeners) listener(token);
  };
  const native: NativeAlerts = {
    permission: async () => permission,
    ask: async () => {
      asked.push(permission);
      await asking;
      if (permission === "undetermined") permission = "granted";
      return permission;
    },
    // As expo-notifications on iOS: each fetch registers again, and the registration announces the token.
    token: async () => {
      fetches += 1;
      announce();
      return token;
    },
    onToken(listener) {
      tokenListeners.add(listener);
      return () => tokenListeners.delete(listener);
    },
  };
  return {
    native,
    asked,
    fetches: () => fetches,
    holdAsk: (until: Promise<void>) => (asking = until),
    deny: () => (permission = "denied"),
    newToken(next: string) {
      token = next;
      announce();
    },
  };
}

function setup(
  options: {
    disk?: KeptDisk;
    permission?: Permission;
    tokenError?: Error;
    onWorkspaceMissing?: () => void;
  } = {},
) {
  const server = testServer();
  const disk = options.disk ?? keptDisk();
  const store = disk.launch();
  const device = fakeNative(options.permission);
  if (options.tokenError) {
    const err = options.tokenError;
    device.native.token = async () => {
      throw err;
    };
  }
  let current = true;
  const signIn: SignIn = {
    origin: OWNER.origin,
    userId: OWNER.userId,
    email: "ice@example.com",
    isCurrent: () => current,
    accountName: async () => "Ice",
    client: createServerClient({
      origin: OWNER.origin,
      token: "t",
      fetch: server.fetch,
      signal: new AbortController().signal,
    }),
  };
  const alerts = createAlerts({
    signIn,
    store,
    native: device.native,
    environment: "production",
    onWorkspaceMissing: options.onWorkspaceMissing,
  });
  const end = () => (current = false);
  return { server, disk, store, device, alerts, end };
}

const ready = (alerts: ReturnType<typeof createAlerts>) =>
  vi.waitFor(() => {
    const state = alerts.state();
    if (state.status === "loading" || (state.status === "ready" && state.busy))
      throw new Error("still loading");
    return state;
  });

describe("alerts", () => {
  it("stay off until turned on, ask then, bind the token, and keep the choice for the next launch", async () => {
    const { server, disk, store, device, alerts } = setup();
    server.on("GET", PATH, off);
    server.on("PUT", PATH, on(7));
    alerts.sync();
    expect(await ready(alerts)).toMatchObject({ status: "ready", on: false });
    expect(device.asked).toEqual([]);
    expect(server.paths().filter((p) => p.endsWith(PATH))).toEqual([`GET ${PATH}`]);

    alerts.turnOn();
    await vi.waitFor(() => expect(alerts.state()).toMatchObject({ on: true, busy: false }));
    expect(device.asked).toEqual(["undetermined"]);
    expect(server.calls.filter((c) => c.path === PATH).at(-1)).toMatchObject({
      method: "PUT",
      body: { token: TOKEN, environment: "production" },
    });
    expect(alerts.generation()).toBe(7);
    expect(await readRegistration(store, OWNER)).toEqual({
      alerts: true,
      generation: 7,
      signingOut: false,
    });

    const relaunch = setup({ disk, permission: "granted" });
    relaunch.server.on("GET", PATH, on(7));
    relaunch.server.on("PUT", PATH, on(8));
    relaunch.alerts.sync();
    await vi.waitFor(() => expect(relaunch.alerts.generation()).toBe(8));
    expect(relaunch.device.asked).toEqual([]);
  });

  it("removes the binding at the server's generation when turned off", async () => {
    const { server, store, alerts } = setup({ permission: "granted" });
    await saveRegistration(store, OWNER, true, 3);
    server.on("GET", PATH, on(3), on(3));
    server.on("PUT", PATH, on(3));
    server.on("DELETE", PATH, off);
    alerts.sync();
    await vi.waitFor(() => expect(alerts.state()).toMatchObject({ on: true }));
    alerts.turnOff();
    await vi.waitFor(() => expect(alerts.state()).toMatchObject({ on: false, busy: false }));
    expect(server.calls.filter((c) => c.path === PATH).at(-1)).toMatchObject({
      method: "DELETE",
      body: { generation: 3 },
    });
    expect(await readRegistration(store, OWNER)).toMatchObject({ alerts: false, generation: null });
  });

  it("show when the system denies them, and remove the binding until it allows them", async () => {
    const { server, store, device, alerts } = setup({ permission: "granted" });
    await saveRegistration(store, OWNER, true, 4);
    device.deny();
    server.on("GET", PATH, on(4));
    server.on("DELETE", PATH, off);
    alerts.sync();
    expect(await ready(alerts)).toMatchObject({ on: false, denied: true });
    expect(server.paths().filter((p) => p.endsWith(PATH))).toEqual([
      `GET ${PATH}`,
      `DELETE ${PATH}`,
    ]);
  });

  it("say the server sends none before prompting, and recover when enabled later", async () => {
    const { server, device, alerts } = setup();
    server.on("GET", PATH, { status: 200, body: { ok: true, available: false } });
    await alerts.sync();
    expect(alerts.state()).toEqual({ status: "unavailable" });
    alerts.turnOn();
    expect(device.asked).toEqual([]);

    server.on("GET", PATH, off);
    server.on("GET", PREFS_PATH, prefsAnswer());
    await alerts.sync();
    expect(alerts.state()).toMatchObject({
      status: "ready",
      on: false,
      confirmed: true,
      preferences: DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
      preferencesProblem: null,
    });
  });

  it("fetch the token once per sync, though each fetch announces it again", async () => {
    const { server, device, store, alerts } = setup({ permission: "granted" });
    await saveRegistration(store, OWNER, true, 1);
    server.on("GET", PATH, on(1));
    server.on("PUT", PATH, on(1));
    await alerts.sync();
    await alerts.sync();
    expect(device.fetches()).toBe(2);
    expect(server.paths().filter((p) => p.endsWith(PATH))).toEqual([
      `GET ${PATH}`,
      `PUT ${PATH}`,
      `GET ${PATH}`,
    ]);
  });

  it("bind again only when the token, the generation or the server's binding changed", async () => {
    const { server, device, store, alerts } = setup({ permission: "granted" });
    await saveRegistration(store, OWNER, true, 1);
    const binds = () => server.paths().filter((p) => p === `PUT ${PATH}`).length;
    server.on("GET", PATH, on(1));
    server.on("PUT", PATH, on(1));
    await alerts.sync();
    expect(binds()).toBe(1);

    // The same token, and the server still lists it at the saved generation: nothing to send.
    await alerts.sync();
    expect(binds()).toBe(1);
    expect(alerts.state()).toMatchObject({ on: true, confirmed: true, problem: null });

    // The server lists this device's binding as gone.
    server.on("GET", PATH, off);
    server.on("PUT", PATH, on(2));
    await alerts.sync();
    expect(binds()).toBe(2);
    expect(alerts.generation()).toBe(2);

    // The server moved the binding to another generation.
    server.on("GET", PATH, on(3));
    server.on("PUT", PATH, on(3));
    await alerts.sync();
    expect(binds()).toBe(3);
    expect(alerts.generation()).toBe(3);

    // The system replaced the token.
    device.newToken("cd".repeat(32));
    await vi.waitFor(() => expect(binds()).toBe(4));
    expect(server.calls.filter((c) => c.path === PATH).at(-1)!.body).toEqual({
      token: "cd".repeat(32),
      environment: "production",
    });
  });

  it("bind at launch though the saved generation matches, since a new run hasn't bound its token yet", async () => {
    const { server, store, alerts } = setup({ permission: "granted" });
    await saveRegistration(store, OWNER, true, 1);
    server.on("GET", PATH, on(1));
    server.on("PUT", PATH, on(1));
    await alerts.sync();
    expect(server.paths().filter((p) => p.endsWith(PATH))).toEqual([`GET ${PATH}`, `PUT ${PATH}`]);
  });

  it("bind a new token when the system replaces it, without fetching it again", async () => {
    const { server, device, store, alerts } = setup({ permission: "granted" });
    await saveRegistration(store, OWNER, true, 1);
    server.on("GET", PATH, on(1));
    server.on("PUT", PATH, on(1), on(2));
    await alerts.sync();
    device.newToken("cd".repeat(32));
    await vi.waitFor(() => expect(alerts.generation()).toBe(2));
    expect(device.fetches()).toBe(1);
    expect(server.calls.filter((c) => c.path === PATH).at(-1)!.body).toEqual({
      token: "cd".repeat(32),
      environment: "production",
    });
  });

  it("keep alerts off when turned off while a new token binds", async () => {
    const { server, store, device, alerts } = setup({ permission: "granted" });
    await saveRegistration(store, OWNER, true, 1);
    const bind = deferred<Answer>();
    server.on("GET", PATH, on(1), on(1), on(2));
    server.on("PUT", PATH, on(1), () => bind.promise);
    server.on("DELETE", PATH, off);
    await alerts.sync();
    device.newToken("cd".repeat(32));
    await vi.waitFor(() =>
      expect(
        server
          .paths()
          .filter((p) => p.endsWith(PATH))
          .at(-1),
      ).toBe(`PUT ${PATH}`),
    );
    const writes = vi.spyOn(store, "transaction");
    const turn = deferred<void>();
    const held = store.transaction(() => turn.promise);
    alerts.turnOff();
    await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(2));
    bind.resolve(on(2));
    // The token's sync has the answer once it queues a save behind the choice, or ends without one.
    await vi.waitFor(() => {
      if (writes.mock.calls.length < 3) expect(alerts.state()).toMatchObject({ busy: false });
    });
    turn.resolve();
    await held;
    await vi.waitFor(() => expect(alerts.state()).toMatchObject({ on: false, busy: false }));
    expect(
      server
        .paths()
        .filter((p) => p.endsWith(PATH))
        .at(-1),
    ).toBe(`DELETE ${PATH}`);
    expect(await readRegistration(store, OWNER)).toMatchObject({ alerts: false, generation: null });
  });

  it("save nothing once the sign-in ends during the prompt", async () => {
    const { server, store, device, alerts, end } = setup();
    server.on("GET", PATH, off);
    await alerts.sync();
    const prompt = deferred<void>();
    device.holdAsk(prompt.promise);
    alerts.turnOn();
    await vi.waitFor(() => expect(device.asked).toHaveLength(1));
    end();
    prompt.resolve();
    await store.transaction(async () => undefined);
    expect(await readRegistration(store, OWNER)).toBeNull();
  });

  it("save nothing once the sign-in ends while the save waits its turn", async () => {
    const { server, store, alerts, end } = setup({ permission: "granted" });
    await saveRegistration(store, OWNER, true, 2);
    server.on("GET", PATH, on(2));
    server.on("PUT", PATH, on(2));
    await alerts.sync();
    const turn = deferred<void>();
    const cleanup = store.transaction(async (sql) => {
      await turn.promise;
      await sql.run("DELETE FROM push_registrations", []);
    });
    alerts.turnOff();
    end();
    turn.resolve();
    await cleanup;
    await store.transaction(async () => undefined);
    expect(await readRegistration(store, OWNER)).toBeNull();
  });

  it("repeat a choice that failed to save on Try again", async () => {
    const { server, disk, store, alerts } = setup({ permission: "granted" });
    server.on("GET", PATH, off);
    server.on("PUT", PATH, on(6));
    await alerts.sync();
    disk.failWrites = /push_registrations/;
    alerts.turnOn();
    expect(await ready(alerts)).toMatchObject({ on: false, problem: "kept" });
    disk.failWrites = null;
    alerts.retry();
    await vi.waitFor(() => expect(alerts.state()).toMatchObject({ on: true, problem: null }));
    expect(await readRegistration(store, OWNER)).toMatchObject({ alerts: true, generation: 6 });
  });

  it("show a failure with the switch where it was, and change nothing once the sign-in ends", async () => {
    const { server, store, alerts, end } = setup({ permission: "granted" });
    await saveRegistration(store, OWNER, true, 5);
    server.on("GET", PATH, "offline");
    alerts.sync();
    expect(await ready(alerts)).toMatchObject({ on: true, problem: "offline" });

    const held = deferred<Answer>();
    server.on("GET", PATH, () => held.promise);
    server.on("PUT", PATH, on(9));
    const syncing = alerts.sync();
    await vi.waitFor(() => expect(server.calls).toHaveLength(2));
    end();
    held.resolve(on(5));
    await syncing;
    expect(server.paths()).not.toContain(`PUT ${PATH}`);
    expect(alerts.generation()).toBe(5);
    expect(await readRegistration(store, OWNER)).toMatchObject({ generation: 5 });
  });

  it("reports denied honestly while offline and stays off when turned off offline", async () => {
    const { server, store, device, alerts } = setup({ permission: "denied" });
    await saveRegistration(store, OWNER, true, 4);
    server.on("GET", PATH, "offline");
    alerts.sync();
    expect(await ready(alerts)).toMatchObject({
      on: false,
      confirmed: false,
      denied: true,
      problem: "offline",
    });
    expect(alertsSummary(alerts.state(), [], 1000)).toBe("blocked");

    alerts.turnOff();
    await vi.waitFor(() =>
      expect(alerts.state()).toMatchObject({
        on: false,
        confirmed: false,
        denied: false,
        busy: false,
        problem: "offline",
      }),
    );

    server.on("GET", PATH, off);
    server.on("GET", PREFS_PATH, prefsAnswer());
    alerts.retry();
    await vi.waitFor(() =>
      expect(alerts.state()).toMatchObject({
        on: false,
        confirmed: true,
        denied: false,
        busy: false,
        problem: null,
      }),
    );
    expect(device.asked).toEqual([]);
    expect(await readRegistration(store, OWNER)).toMatchObject({ alerts: false });
  });

  it("reflects saved opt-in while offline so the user can turn alerts back off", async () => {
    const { server, store, alerts } = setup();
    server.on("GET", PATH, off);
    server.on("GET", PREFS_PATH, prefsAnswer());
    await alerts.sync();
    expect(alerts.state()).toMatchObject({ on: false, confirmed: true });

    server.on("GET", PATH, "offline");
    alerts.turnOn();
    await vi.waitFor(() =>
      expect(alerts.state()).toMatchObject({
        on: true,
        confirmed: false,
        busy: false,
        problem: "offline",
      }),
    );
    expect(await readRegistration(store, OWNER)).toMatchObject({ alerts: true });

    alerts.turnOff();
    await vi.waitFor(() =>
      expect(alerts.state()).toMatchObject({
        on: false,
        confirmed: false,
        busy: false,
        problem: "offline",
      }),
    );
    expect(await readRegistration(store, OWNER)).toMatchObject({ alerts: false });
  });

  it("loads and serializes preference updates and reloads on 404", async () => {
    const onWorkspaceMissing = vi.fn();
    const { server, alerts } = setup({ permission: "granted", onWorkspaceMissing });
    const initial: PushNotificationPreferences = {
      ...DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
      mutedWorkspaceIds: ["gone"],
    };
    server.on("GET", PATH, off);
    server.on("GET", PREFS_PATH, prefsAnswer(initial));
    await alerts.sync();
    expect(alerts.state()).toMatchObject({
      status: "ready",
      on: false,
      preferences: initial,
    });

    const firstPatch = deferred<Answer>();
    const afterFirst: PushNotificationPreferences = {
      ...initial,
      showPreviews: false,
    };
    const afterSecond: PushNotificationPreferences = {
      ...afterFirst,
      sound: false,
    };
    server.on("PATCH", PREFS_PATH, () => firstPatch.promise, prefsAnswer(afterSecond));
    alerts.updatePreferences("showPreviews", { showPreviews: false });
    alerts.updatePreferences("sound", { sound: false });
    expect(alerts.state()).toMatchObject({
      preferencesBusy: new Set(["showPreviews", "sound"]),
    });
    firstPatch.resolve(prefsAnswer(afterFirst));
    await vi.waitFor(() =>
      expect(alerts.state()).toMatchObject({
        preferences: afterSecond,
        preferencesBusy: new Set(),
        preferencesProblem: null,
      }),
    );

    const getsBefore = server.calls.filter(
      (c) => c.method === "GET" && c.path === PREFS_PATH,
    ).length;
    const cleaned: PushNotificationPreferences = { ...afterSecond, mutedWorkspaceIds: [] };
    server.on("PATCH", PREFS_PATH, { status: 404, body: { ok: false } });
    server.on("GET", PREFS_PATH, prefsAnswer(cleaned));
    alerts.updatePreferences("ws:gone", { workspaceMute: { workspaceId: "gone", muted: false } });
    await vi.waitFor(() =>
      expect(alerts.state()).toMatchObject({
        preferences: cleaned,
        preferencesBusy: new Set(),
        preferencesProblem: null,
      }),
    );
    expect(server.calls.filter((c) => c.method === "GET" && c.path === PREFS_PATH).length).toBe(
      getsBefore + 1,
    );
    expect(onWorkspaceMissing).toHaveBeenCalledTimes(1);
  });

  it("retries a failed preference PATCH on Try again until it succeeds or changes", async () => {
    const { server, alerts } = setup({ permission: "granted" });
    server.on("GET", PATH, off);
    server.on("GET", PREFS_PATH, prefsAnswer());
    await alerts.sync();

    server.on("PATCH", PREFS_PATH, "offline");
    alerts.updatePreferences("showPreviews", { showPreviews: false });
    await vi.waitFor(() =>
      expect(alerts.state()).toMatchObject({
        preferences: DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
        preferencesBusy: new Set(),
        preferencesProblem: "offline",
      }),
    );

    const getsBefore = server.calls.filter(
      (c) => c.method === "GET" && c.path === PREFS_PATH,
    ).length;
    const retryAnswer = deferred<Answer>();
    const updated: PushNotificationPreferences = {
      ...DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
      showPreviews: false,
    };
    server.on("PATCH", PREFS_PATH, () => retryAnswer.promise);
    alerts.retryPreferences();
    expect(alerts.state()).toMatchObject({
      preferencesBusy: new Set(["showPreviews"]),
      preferencesProblem: "offline",
    });
    retryAnswer.resolve(prefsAnswer(updated));
    await vi.waitFor(() =>
      expect(alerts.state()).toMatchObject({
        preferences: updated,
        preferencesBusy: new Set(),
        preferencesProblem: null,
      }),
    );
    expect(server.calls.filter((c) => c.method === "GET" && c.path === PREFS_PATH).length).toBe(
      getsBefore,
    );
    expect(
      server.calls.filter((c) => c.method === "PATCH" && c.path === PREFS_PATH).at(-1),
    ).toMatchObject({
      body: { showPreviews: false },
    });

    server.on("PATCH", PREFS_PATH, "offline");
    alerts.updatePreferences("sound", { sound: false });
    await vi.waitFor(() => expect(alerts.state()).toMatchObject({ preferencesProblem: "offline" }));
    const soundOn: PushNotificationPreferences = { ...updated, sound: true };
    server.on("PATCH", PREFS_PATH, prefsAnswer(soundOn));
    alerts.updatePreferences("sound", { sound: true });
    await vi.waitFor(() =>
      expect(alerts.state()).toMatchObject({
        preferences: soundOn,
        preferencesProblem: null,
      }),
    );
  });

  it("loads and edits account preferences even when native token lookup fails", async () => {
    const { server, store, alerts } = setup({
      permission: "granted",
      tokenError: new Error("APNs token unavailable"),
    });
    await saveRegistration(store, OWNER, true, 2);
    server.on("GET", PATH, on(2));
    server.on("GET", PREFS_PATH, prefsAnswer());
    await alerts.sync();
    expect(alerts.state()).toMatchObject({
      status: "ready",
      on: true,
      confirmed: false,
      problem: "kept",
      preferences: DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
      preferencesProblem: null,
    });

    const updated: PushNotificationPreferences = {
      ...DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
      showPreviews: false,
    };
    server.on("PATCH", PREFS_PATH, prefsAnswer(updated));
    alerts.updatePreferences("showPreviews", { showPreviews: false });
    await vi.waitFor(() =>
      expect(alerts.state()).toMatchObject({
        problem: "kept",
        preferences: updated,
        preferencesProblem: null,
      }),
    );
  });

  it("recovers from a non-retryable 400 preference error without wedging sync", async () => {
    const { server, alerts } = setup({ permission: "granted" });
    server.on("GET", PATH, off);
    server.on("GET", PREFS_PATH, prefsAnswer());
    await alerts.sync();

    server.on("PATCH", PREFS_PATH, { status: 400, body: { ok: false, error: "bad_request" } });
    alerts.updatePreferences("quiet", {
      quietHours: { startMinute: 22 * 60, endMinute: 8 * 60, timeZone: "Future/Zone" },
    });
    await vi.waitFor(() =>
      expect(alerts.state()).toMatchObject({
        preferencesBusy: new Set(),
        preferencesProblem: "refused",
      }),
    );

    const getsBefore = server.calls.filter(
      (c) => c.method === "GET" && c.path === PREFS_PATH,
    ).length;
    server.on("GET", PREFS_PATH, prefsAnswer());
    alerts.retryPreferences();
    await vi.waitFor(() => expect(alerts.state()).toMatchObject({ preferencesProblem: null }));
    expect(server.calls.filter((c) => c.method === "GET" && c.path === PREFS_PATH).length).toBe(
      getsBefore + 1,
    );

    // Two offline failures stay queued by key, and a 400 on another key does not erase them.
    server.on("PATCH", PREFS_PATH, "offline", "offline", {
      status: 400,
      body: { ok: false, error: "bad_request" },
    });
    alerts.updatePreferences("showPreviews", { showPreviews: false });
    alerts.updatePreferences("sound", { sound: false });
    alerts.updatePreferences("quiet", {
      quietHours: { startMinute: 22 * 60, endMinute: 8 * 60, timeZone: "Future/Zone" },
    });
    await vi.waitFor(() =>
      expect(alerts.state()).toMatchObject({
        preferencesBusy: new Set(),
        preferencesProblem: "refused",
      }),
    );

    const noPreviews: PushNotificationPreferences = {
      ...DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
      showPreviews: false,
    };
    const bothOff: PushNotificationPreferences = { ...noPreviews, sound: false };
    server.on("PATCH", PREFS_PATH, prefsAnswer(noPreviews), prefsAnswer(bothOff));
    alerts.retryPreferences();
    await vi.waitFor(() =>
      expect(alerts.state()).toMatchObject({
        preferences: bothOff,
        preferencesBusy: new Set(),
        preferencesProblem: null,
      }),
    );
  });

  it("computes honest summary labels and next boundary times for pause and quiet hours", () => {
    const base = {
      status: "ready" as const,
      on: true,
      confirmed: true,
      denied: false,
      busy: false,
      problem: null,
      preferences: DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
      clockOffsetMs: 0,
      preferencesBusy: new Set<string>(),
      preferencesProblem: null,
    };
    const now = Date.UTC(2026, 5, 15, 14, 30); // 22:30 Asia/Singapore
    expect(alertsSummary({ status: "loading" }, ["w1"], now)).toBeNull();
    expect(alertsSummary({ status: "unavailable" }, ["w1"], now)).toBe("unavailable");
    expect(alertsSummary({ ...base, denied: true }, ["w1"], now)).toBe("blocked");
    expect(alertsSummary({ ...base, confirmed: false }, ["w1"], now)).toBe("needs-attention");
    expect(alertsSummary({ ...base, on: false }, ["w1"], now)).toBe("off");
    expect(alertsSummary(base, ["w1"], now)).toBe("on");
    expect(
      alertsSummary(
        { ...base, preferences: { ...base.preferences, pausedUntilMs: now + 60_000 } },
        ["w1"],
        now,
      ),
    ).toBe("paused");
    expect(
      alertsSummary(
        {
          ...base,
          preferences: {
            ...base.preferences,
            quietHours: { startMinute: 22 * 60, endMinute: 8 * 60, timeZone: "Asia/Singapore" },
          },
        },
        ["w1"],
        now,
      ),
    ).toBe("quiet-hours");
    expect(
      alertsSummary(
        {
          ...base,
          preferences: {
            ...base.preferences,
            categories: { mention: false, dm: false, reply: false, agent: false },
          },
        },
        ["w1"],
        now,
      ),
    ).toBe("muted");
    expect(
      alertsSummary(
        { ...base, preferences: { ...base.preferences, mutedWorkspaceIds: ["w1"] } },
        ["w1"],
        now,
      ),
    ).toBe("muted");
    expect(
      nextAlertsBoundaryMs(
        { ...base, preferences: { ...base.preferences, pausedUntilMs: now + 5_000 } },
        now,
      ),
    ).toBe(now + 5_000);

    // Phone clock 1 hour ahead of relay still reports a 30-minute pause and wakes at relay expiry.
    const serverNow = now - 60 * 60_000;
    const skewed = {
      ...base,
      clockOffsetMs: serverNow - now,
      preferences: { ...base.preferences, pausedUntilMs: serverNow + 30 * 60_000 },
    };
    expect(alertsSummary(skewed, ["w1"], now)).toBe("paused");
    expect(nextAlertsBoundaryMs(skewed, now)).toBe(now + 30 * 60_000);
    expect(alertsSummary(skewed, ["w1"], now + 30 * 60_000)).toBe("on");
  });
});

describe("a pending Sign out's row", () => {
  it("holds until it ends, and alerts can't change it meanwhile", async () => {
    const store = keptDisk().launch();
    const rows = pendingSignOuts(store);
    await saveRegistration(store, OWNER, true, 2);
    await rows.begin(OWNER);
    expect(await rows.isPending(OWNER)).toBe(true);
    await saveRegistration(store, OWNER, true, 3);
    expect(await readRegistration(store, OWNER)).toEqual({
      alerts: true,
      generation: 2,
      signingOut: true,
    });
    expect(await rows.isPending({ ...OWNER, userId: "u-2" })).toBe(false);
    await rows.end(OWNER);
    expect(await readRegistration(store, OWNER)).toBeNull();
  });
});

describe("a tapped alert", () => {
  const list = [
    { workspaceId: "ws-1", name: "Trip", canOpen: true, showOnPhone: true, role: "owner" },
    { workspaceId: "ws-2", name: "Work", canOpen: true, showOnPhone: false, role: "owner" },
  ] as const;
  const data = { generation: 4, workspaceId: "ws-1", threadId: "t-1", messageId: "m-1" };

  it("opens its message only for this sign-in's binding and a workspace the phone shows", () => {
    expect(alertTarget({ ...data, deliveryId: "d" }, 4, list)).toEqual({
      workspaceId: "ws-1",
      threadId: "t-1",
      messageId: "m-1",
    });
    expect(alertTarget(data, 5, list)).toBeNull();
    expect(alertTarget(data, null, list)).toBeNull();
    expect(alertTarget({ ...data, workspaceId: "ws-2" }, 4, list)).toBeNull();
    expect(alertTarget({ ...data, workspaceId: "ws-3" }, 4, list)).toBeNull();
    expect(alertTarget({ ...data, messageId: "" }, 4, list)).toBeNull();
    expect(alertTarget({ ...data, generation: "4" }, 4, list)).toBeNull();
  });

  it("reads an iOS alert's IDs from its push payload, which content.data leaves out", () => {
    const aps = { alert: { title: "Trip", body: "Done." }, sound: "default", "thread-id": "k" };
    const ios = { content: { data: null }, trigger: { type: "push", payload: { aps, ...data } } };
    expect(alertTarget(tapData(ios), 4, list)).toEqual({
      workspaceId: "ws-1",
      threadId: "t-1",
      messageId: "m-1",
    });
    const android = { content: { data }, trigger: { type: "push", remoteMessage: {} } };
    expect(tapData(android)).toBe(data);
    const nested = { content: { data }, trigger: { type: "push", payload: { aps, body: data } } };
    expect(tapData(nested)).toBe(data);
  });

  function tapping() {
    const server = testServer();
    let current = true;
    const signIn: SignIn = {
      origin: OWNER.origin,
      userId: OWNER.userId,
      email: "ice@example.com",
      isCurrent: () => current,
      accountName: async () => "Ice",
      client: createServerClient({
        origin: OWNER.origin,
        token: "t",
        fetch: server.fetch,
        signal: new AbortController().signal,
      }),
    };
    const listed = (workspaces: unknown) => ({ status: 200, body: { ok: true, workspaces } });
    const tap = () => openTap(signIn, data, () => 4, null);
    return { server, signIn, listed, tap, end: () => (current = false) };
  }

  it("opens only what the server lists now, waits offline, and drops a tap the sign-in outlived", async () => {
    const { server, listed, tap, end } = tapping();
    server.on("GET", "/sync/account/workspaces", listed(list));
    expect(await tap()).toEqual({ workspaceId: "ws-1", threadId: "t-1", messageId: "m-1" });
    server.on("GET", "/sync/account/workspaces", listed([{ ...list[0], canOpen: false }]));
    expect(await tap()).toBe("home");
    server.on("GET", "/sync/account/workspaces", { status: 403, body: { ok: false } });
    expect(await tap()).toBe("home");
    server.on("GET", "/sync/account/workspaces", "offline");
    expect(await tap()).toBe("offline");
    const held = deferred<Answer>();
    server.on("GET", "/sync/account/workspaces", () => held.promise);
    const late = tap();
    end();
    held.resolve(listed(list));
    expect(await late).toBeNull();
  });

  it("opens its workspace on the phone, though the list the phone kept had it closed", async () => {
    const { server, signIn, listed } = tapping();
    server.on(
      "GET",
      "/sync/account/workspaces",
      listed([{ ...list[0], canOpen: false }]),
      listed(list),
    );
    const workspaces = createWorkspaceList(signIn);
    const open = createOpenWorkspace({ signIn, list: workspaces, cache: createReadCache() });
    open.subscribe(() => {});
    workspaces.reload();
    await vi.waitFor(() => expect(workspaces.state()).toMatchObject({ status: "ready" }));
    expect(open.state().currentWorkspaceId).toBeNull();
    expect(await openTap(signIn, data, () => 4, workspaces)).toMatchObject({ workspaceId: "ws-1" });
    open.choose("ws-1");
    expect(open.state().currentWorkspaceId).toBe("ws-1");
    open.stop();
  });

  it("shows the list's failure when a tap's read fails after the first read started", async () => {
    const { server, signIn } = tapping();
    const first = deferred<Answer>();
    server.on("GET", "/sync/account/workspaces", () => first.promise);
    const workspaces = createWorkspaceList(signIn);
    workspaces.reload();
    server.on("GET", "/sync/account/workspaces", "offline");
    expect(await openTap(signIn, data, () => 4, workspaces)).toBe("offline");
    first.resolve({ status: 200, body: { ok: true, workspaces: list } });
    await vi.waitFor(() =>
      expect(workspaces.state()).toMatchObject({ status: "failed", problem: "offline" }),
    );
  });

  it("goes Home when a newer read overtakes a tap's read before the list has loaded", async () => {
    const { server, signIn, listed } = tapping();
    const tapRead = deferred<Answer>();
    server.on("GET", "/sync/account/workspaces", () => tapRead.promise);
    const workspaces = createWorkspaceList(signIn);
    const tapped = openTap(signIn, data, () => 4, workspaces);
    const reload = deferred<Answer>();
    server.on("GET", "/sync/account/workspaces", () => reload.promise);
    workspaces.reload();
    tapRead.resolve(listed(list));
    expect(await tapped).toBe("home");
    reload.resolve(listed(list));
    await vi.waitFor(() => expect(workspaces.state()).toMatchObject({ status: "ready" }));
  });

  it("keeps a workspace hidden that the person hid while the tap was reading the list", async () => {
    const { server, signIn, listed } = tapping();
    server.on("GET", "/sync/account/workspaces", listed(list));
    server.on("PATCH", "/sync/account/workspaces/ws-1", {
      status: 200,
      body: { ok: true, showOnPhone: false },
    });
    const workspaces = createWorkspaceList(signIn);
    workspaces.reload();
    await vi.waitFor(() => expect(workspaces.state()).toMatchObject({ status: "ready" }));
    const held = deferred<Answer>();
    server.on("GET", "/sync/account/workspaces", () => held.promise);
    const tapped = openTap(signIn, data, () => 4, workspaces);
    server.on("GET", "/sync/account/workspaces", listed([{ ...list[0], showOnPhone: false }]));
    workspaces.setShowOnPhone("ws-1", false);
    await vi.waitFor(() =>
      expect(workspaces.state()).toMatchObject({
        workspaces: [{ showOnPhone: false }],
        pending: new Set(),
      }),
    );
    held.resolve(listed(list));
    expect(await tapped).toBe("home");
    expect(workspaces.state()).toMatchObject({ workspaces: [{ showOnPhone: false }] });
  });

  it("routes a direct message push tap straight to the conversation without needing workspaces", async () => {
    const { signIn } = tapping();
    const directData = { generation: 4, directConversationId: "dm-conv-1", messageId: "m-1" };
    expect(alertTarget(directData, 4, [])).toEqual({
      kind: "direct",
      conversationId: "dm-conv-1",
    });
    expect(alertTarget(directData, 5, [])).toBeNull();
    expect(await openTap(signIn, directData, () => 4, null)).toEqual({
      kind: "direct",
      conversationId: "dm-conv-1",
    });
  });
});
