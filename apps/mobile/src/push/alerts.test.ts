import {
  DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
  type PushNotificationPreferences,
} from "@dohc/workspace-contracts/push-subscriptions";
import { describe, expect, it, vi } from "vitest";
import type { SignIn } from "../server/account";
import { createServerClient } from "../server/client";
import { pendingSignOuts, readRegistration, saveRegistration } from "../server/pushRegistration";
import { keptDisk, type KeptDisk } from "../server/testKeptDisk";
import { deferred, testServer, type Answer } from "../server/testServer";
import { createWorkspaceList } from "../server/workspaceList";
import { alertTarget, createAlerts, openTap, type NativeAlerts, type Permission } from "./alerts";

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
