import { DEFAULT_PUSH_NOTIFICATION_PREFERENCES } from "@dohc/workspace-contracts/push-subscriptions";
import { describe, expect, it, vi } from "vitest";
import type { SignIn } from "../server/account";
import { createServerClient } from "../server/client";
import { readRegistration, saveRegistration } from "../server/pushRegistration";
import { keptDisk, type KeptDisk } from "../server/testKeptDisk";
import { deferred, testServer, type Answer } from "../server/testServer";
import { androidDevices, appleDevices, type PushDevices } from "../server/pushDevices";
import {
  alertTarget,
  createAlerts,
  NotRegisteredError,
  openTap,
  type NativeAlerts,
  type Permission,
  type TokenRequest,
} from "./alerts";

const TOKEN = "ab".repeat(32);
const PATH = "/sync/push/devices";
const OWNER = { origin: "https://dohc.example.com", userId: "u-1" };
const off = { status: 200, body: { ok: true, available: true, enabled: false, generation: null } };
const on = (generation: number) => ({
  status: 200,
  body: { ok: true, available: true, enabled: true, generation },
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
    devices?: PushDevices;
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
    devices: options.devices ?? appleDevices("production"),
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
  it.each([false, true])(
    "retries a failed choice only while its failure is shown (sync first: %s)",
    async (refresh) => {
      const { server, disk, store, alerts } = setup({ permission: "granted" });
      await saveRegistration(store, OWNER, true, 3);
      server.on("GET", PATH, on(3));
      server.on("PUT", PATH, on(3));
      server.on("DELETE", PATH, off);
      await alerts.sync();
      disk.failWrites = /INSERT INTO push_registrations/;
      alerts.turnOff();
      expect(await ready(alerts)).toMatchObject({ problem: "kept", on: true });
      disk.failWrites = null;
      if (refresh) {
        await alerts.sync();
        expect(alerts.state()).toMatchObject({ problem: null, on: true });
        server.on("GET", PATH, "offline");
        await alerts.sync();
        expect(alerts.state()).toMatchObject({ problem: "offline" });
        server.on("GET", PATH, on(3));
      }
      alerts.retry();
      expect(await ready(alerts)).toMatchObject({ on: refresh, problem: null });
      expect(await readRegistration(store, OWNER)).toMatchObject({ alerts: refresh });
    },
  );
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
});

describe("a tapped alert", () => {
  const list = [
    { workspaceId: "ws-1", name: "Trip", canOpen: true, showOnPhone: true },
    { workspaceId: "ws-2", name: "Work", canOpen: true, showOnPhone: false },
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
});

it("still say alerts are on at a launch the server can't be reached from, so they can be turned off", async () => {
  const { server, store, alerts } = setup({ permission: "granted" });
  await saveRegistration(store, OWNER, true, 7);
  server.on("GET", PATH, { status: 503, body: {} });
  await alerts.sync();
  expect(alerts.state()).toMatchObject({ on: true, problem: "server-busy", confirmed: false });
});

describe("alerts on Android", () => {
  const ANDROID = "/sync/push/android-devices";
  const KEY = `B${"k".repeat(86)}`;
  const answer = (generation: number | null, serverKey = KEY) => ({
    status: 200,
    body: {
      ok: true,
      available: true,
      enabled: generation !== null,
      generation,
      vapidPublicKey: serverKey,
    },
  });
  const address = (name: string, serverKey: string) => ({
    endpoint: `https://fcm.googleapis.com/fcm/send/${name.padEnd(24, "x")}`,
    p256dh: `B${"p".repeat(86)}`,
    auth: `${"a".repeat(21)}A`,
    vapidPublicKey: serverKey,
  });

  /** A phone whose Google registrations are counted: `reuse` answers with the last, anything else makes one. */
  function android(options: { playServices?: boolean; disk?: KeptDisk } = {}) {
    const made = setup({
      permission: "granted",
      devices: androidDevices(() => options.playServices ?? true),
      ...(options.disk ? { disk: options.disk } : {}),
    });
    const requests: TokenRequest[] = [];
    let registrations = 0;
    let released = 0;
    made.device.native.token = async (request) => {
      requests.push(request);
      if (!request.reuse || registrations === 0) registrations += 1;
      return JSON.stringify(address(`n${registrations}`, request.serverKey!));
    };
    made.device.native.release = () => void (released += 1);
    const bodies = () =>
      made.server.calls.filter((c) => c.path === ANDROID && c.method === "PUT").map((c) => c.body);
    return { ...made, requests, bodies, released: () => released };
  }

  it("register with the server's key, for this sign-in", async () => {
    const { server, alerts, requests, bodies } = android();
    server.on("GET", ANDROID, answer(null));
    server.on("PUT", ANDROID, answer(3));
    alerts.sync();
    await ready(alerts);
    alerts.turnOn();
    await vi.waitFor(() => expect(alerts.state()).toMatchObject({ on: true, busy: false }));
    expect(requests).toEqual([
      expect.objectContaining({ owner: `${OWNER.origin} ${OWNER.userId}`, serverKey: KEY }),
    ]);
    expect(bodies()).toEqual([address("n1", KEY)]);
    expect(alerts.generation()).toBe(3);
  });

  it("keep the address while the server holds it, and make another once the server has let it go", async () => {
    const { server, disk, store, alerts, requests, bodies } = android();
    await saveRegistration(store, OWNER, true, 3);
    server.on("GET", ANDROID, answer(3));
    server.on("PUT", ANDROID, answer(3));
    await alerts.sync();
    expect(requests.at(-1)).toMatchObject({ reuse: true });
    // Google ended the address, so the server ended the binding.
    server.on("GET", ANDROID, answer(null));
    server.on("PUT", ANDROID, answer(4));
    await alerts.sync();
    expect(requests.at(-1)).toMatchObject({ reuse: false });
    expect(bodies().at(-1)).toEqual(address("n2", KEY));
    expect(await readRegistration(disk.launch(), OWNER)).toMatchObject({ generation: 4 });
  });

  it("say when the phone has no Google Play services, or the server none of this, and ask neither for more", async () => {
    const without = android({ playServices: false });
    await without.alerts.sync();
    expect(without.alerts.state()).toEqual({ status: "unavailable", needsPlayServices: true });
    expect(without.server.paths().filter((p) => p.includes("push"))).toEqual([]);
    const older = android();
    older.server.on("GET", ANDROID, { status: 404, body: { error: "not_found" } });
    await older.alerts.sync();
    expect(older.alerts.state()).toEqual({ status: "unavailable" });
  });

  it("say when Google didn't register the phone, and try again when asked", async () => {
    const { server, store, device, alerts } = android();
    await saveRegistration(store, OWNER, true, null);
    server.on("GET", ANDROID, answer(null));
    server.on("PUT", ANDROID, answer(5));
    const works = device.native.token;
    device.native.token = async () => {
      throw new NotRegisteredError();
    };
    await alerts.sync();
    expect(alerts.state()).toMatchObject({ problem: "not-registered", confirmed: false });
    device.native.token = works;
    alerts.retry();
    await vi.waitFor(() =>
      expect(alerts.state()).toMatchObject({ on: true, problem: null, confirmed: true }),
    );
  });

  it("let the phone's registration go when turned off or not allowed, before the server answers", async () => {
    const { server, store, alerts, released } = android();
    await saveRegistration(store, OWNER, true, 3);
    server.on("GET", ANDROID, answer(3));
    server.on("PUT", ANDROID, answer(3));
    server.on("DELETE", ANDROID, answer(null));
    await alerts.sync();
    expect(released()).toBe(0);
    const held = deferred<Answer>();
    server.on("GET", ANDROID, () => held.promise);
    alerts.turnOff();
    await vi.waitFor(() => expect(released()).toBeGreaterThan(0));
    held.resolve(answer(3));
    await vi.waitFor(() => expect(alerts.state()).toMatchObject({ on: false, busy: false }));
    expect(await readRegistration(store, OWNER)).toMatchObject({ alerts: false });

    const denied = android();
    await saveRegistration(denied.store, OWNER, true, 3);
    denied.server.on("GET", ANDROID, answer(3));
    denied.server.on("DELETE", ANDROID, answer(null));
    denied.device.deny();
    await denied.alerts.sync();
    expect(denied.released()).toBeGreaterThan(0);
    expect(denied.requests).toEqual([]);
    expect(denied.alerts.state()).toMatchObject({ on: false, denied: true });
  });

  it("turned off while a sync waits, let go at once, and that sync registers and binds nothing", async () => {
    const { server, store, alerts, requests, bodies, released } = android();
    await saveRegistration(store, OWNER, true, 3);
    server.on("GET", ANDROID, answer(3));
    server.on("PUT", ANDROID, answer(3));
    server.on("DELETE", ANDROID, answer(null));
    await alerts.sync();
    const bound = bodies().length;
    const asked = requests.length;
    const held = deferred<Answer>();
    server.on("GET", ANDROID, () => held.promise);
    const waiting = alerts.sync();
    alerts.turnOff();
    await vi.waitFor(() => expect(released()).toBe(1));
    server.on("GET", ANDROID, answer(3));
    held.resolve(answer(3));
    await waiting;
    await vi.waitFor(() => expect(alerts.state()).toMatchObject({ on: false, busy: false }));
    expect([requests.length, bodies().length]).toEqual([asked, bound]);
  });

  it("don't bind an address from before they were turned off", async () => {
    const { server, store, device, alerts, bodies } = android();
    await saveRegistration(store, OWNER, true, 3);
    server.on("GET", ANDROID, answer(3));
    server.on("PUT", ANDROID, answer(3));
    server.on("DELETE", ANDROID, answer(null));
    await alerts.sync();
    // Google changes the address, and the server can't be reached to say so.
    server.on("GET", ANDROID, { status: 503, body: {} });
    device.newToken(JSON.stringify(address("stale", KEY)));
    await vi.waitFor(() => expect(alerts.state()).toMatchObject({ problem: "server-busy" }));
    server.on("GET", ANDROID, answer(null));
    alerts.turnOff();
    await vi.waitFor(() => expect(alerts.state()).toMatchObject({ on: false, busy: false }));
    alerts.turnOn();
    await vi.waitFor(() => expect(alerts.state()).toMatchObject({ on: true, busy: false }));
    expect(bodies().at(-1)).not.toEqual(address("stale", KEY));
  });

  it("ask Google again rather than bind an announced address made with an older server key", async () => {
    const { server, store, device, alerts, requests, bodies } = android();
    await saveRegistration(store, OWNER, true, 3);
    server.on("GET", ANDROID, answer(3));
    server.on("PUT", ANDROID, answer(3));
    await alerts.sync();
    const asked = requests.length;
    device.newToken(JSON.stringify(address("old", `B${"o".repeat(86)}`)));
    await vi.waitFor(() => expect(requests.length).toBe(asked + 1));
    await ready(alerts);
    for (const body of bodies()) expect(body).toMatchObject({ vapidPublicKey: KEY });
    expect(alerts.state()).toMatchObject({ on: true, problem: null });
  });

  it("register again with a key the server took while they registered", async () => {
    const { server, store, alerts, bodies } = android();
    const next = `B${"n".repeat(86)}`;
    await saveRegistration(store, OWNER, true, null);
    let key = KEY;
    server.on("GET", ANDROID, () => answer(null, key));
    server.on("PUT", ANDROID, (call) => {
      if ((call.body as { vapidPublicKey: string }).vapidPublicKey === next) return answer(6, next);
      key = next;
      return { status: 409, body: { ok: false, error: "changed", code: "conflict" } };
    });
    await alerts.sync();
    expect(bodies()).toHaveLength(2);
    expect(alerts.state()).toMatchObject({ on: true, problem: null, confirmed: true });
  });

  it("are blocked when Android blocks the kind the sound choice uses, whatever the other is", async () => {
    const { server, store, device, alerts } = android();
    await saveRegistration(store, OWNER, true, 3);
    server.on("GET", ANDROID, answer(3));
    server.on("PUT", ANDROID, answer(3));
    server.on("DELETE", ANDROID, answer(null));
    server.on("GET", "/sync/push/devices/preferences", {
      status: 200,
      body: {
        ok: true,
        available: true,
        serverNowMs: Date.now(),
        preferences: { ...DEFAULT_PUSH_NOTIFICATION_PREFERENCES, sound: false },
      },
    });
    const asked: Array<boolean | null> = [];
    device.native.permission = async (sound) => {
      asked.push(sound);
      return sound === false ? "denied" : "granted";
    };
    await alerts.sync();
    expect(asked).toEqual([null, false]);
    expect(alerts.state()).toMatchObject({ on: false, denied: true });
  });

  it("keep a silent registration at a launch where only alerts with sound are blocked", async () => {
    const { server, store, device, alerts, released } = android();
    await saveRegistration(store, OWNER, true, 3);
    server.on("GET", ANDROID, answer(3));
    server.on("PUT", ANDROID, answer(3));
    server.on("GET", "/sync/push/devices/preferences", {
      status: 200,
      body: {
        ok: true,
        available: true,
        serverNowMs: Date.now(),
        preferences: { ...DEFAULT_PUSH_NOTIFICATION_PREFERENCES, sound: false },
      },
    });
    device.native.permission = async (sound) => (sound === true ? "denied" : "granted");
    await alerts.sync();
    expect(released()).toBe(0);
    expect(alerts.state()).toMatchObject({ on: true, denied: false });
  });

  it("register again once, not forever, while servers answer with different keys", async () => {
    const { server, store, alerts, requests } = android();
    await saveRegistration(store, OWNER, true, null);
    let turn = 0;
    server.on("GET", ANDROID, () => answer(null, `B${String(turn++ % 2).repeat(86)}`));
    server.on("PUT", ANDROID, {
      status: 409,
      body: { ok: false, error: "changed", code: "conflict" },
    });
    await alerts.sync();
    expect(requests).toHaveLength(2);
    expect(alerts.state()).toMatchObject({ problem: "refused", confirmed: false });
  });

  it("bind only an address the server takes", async () => {
    const { server, store, device, alerts, bodies } = android();
    await saveRegistration(store, OWNER, true, null);
    server.on("GET", ANDROID, answer(null));
    device.native.token = async () =>
      JSON.stringify({ ...address("n1", KEY), endpoint: "https://push.example.com/x" });
    await alerts.sync();
    expect(bodies()).toEqual([]);
    expect(alerts.state()).toMatchObject({ problem: "invalid" });
  });
});
