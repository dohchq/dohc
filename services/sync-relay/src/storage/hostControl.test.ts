import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHostEpoch, type HostControlSnapshot } from "@dohc/live-session-contract/host-control";
import { afterEach, expect, it } from "vitest";
import {
  openSyncRelayStorage,
  type LiveHostConnectionCoordinate,
  type SyncRelayStorage,
} from "../storage";

const roots: string[] = [];
const storages: SyncRelayStorage[] = [];

afterEach(async () => {
  for (const storage of storages.splice(0)) storage.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function newStorage(): Promise<SyncRelayStorage> {
  const root = await mkdtemp(join(tmpdir(), "dohc-host-control-"));
  roots.push(root);
  const storage = openSyncRelayStorage(join(root, "relay.sqlite"));
  storages.push(storage);
  return storage;
}

const allow = (): void => undefined;

const DEVICE: LiveHostConnectionCoordinate = {
  connectionId: "device-connection-1",
  hostEpoch: parseHostEpoch(1),
  hostId: "device-host-1",
  instanceId: "device-instance-1",
  mode: "device",
};

const SERVICE: LiveHostConnectionCoordinate = {
  connectionId: "service-connection-1",
  hostEpoch: parseHostEpoch(2),
  hostId: "service-host-1",
  instanceId: "service-instance-1",
  mode: "service",
};

function register(
  storage: SyncRelayStorage,
  coordinate: LiveHostConnectionCoordinate,
  updatedAtMs: number,
) {
  return storage.registerLiveHost({ ...coordinate, guard: allow, updatedAtMs });
}

function disconnect(
  storage: SyncRelayStorage,
  coordinate: LiveHostConnectionCoordinate,
  updatedAtMs: number,
) {
  return storage.disconnectLiveHost({ ...coordinate, guard: allow, updatedAtMs });
}

function provisionAndRegister(storage: SyncRelayStorage): HostControlSnapshot {
  const provisioned = storage.provisionLiveHostControl({
    guard: allow,
    hostId: DEVICE.hostId,
    mode: DEVICE.mode,
    updatedAtMs: 10,
  });
  expect(provisioned.ok).toBe(true);
  const registered = register(storage, DEVICE, 11);
  if (!registered.ok) throw new Error(`registration refused: ${registered.reason}`);
  return registered.snapshot;
}

function completeTransition(
  storage: SyncRelayStorage,
  from: LiveHostConnectionCoordinate,
  to: LiveHostConnectionCoordinate,
  transitionId: string,
): HostControlSnapshot {
  const begun = storage.beginLiveHostTransition({
    from,
    guard: allow,
    startedAtMs: 20,
    toHostId: to.hostId,
    toMode: to.mode,
    transitionId,
  });
  if (!begun.ok || begun.snapshot.transition === null) throw new Error("transition did not begin");
  const { transitionGeneration } = begun.snapshot.transition;
  const committed = storage.commitLiveHostTransitionEpoch({
    transitionGeneration,
    transitionId,
    updatedAtMs: 21,
  });
  if (!committed.ok) throw new Error(`commit refused: ${committed.reason}`);
  const activated = storage.activateLiveHostTransition({
    ...to,
    guard: allow,
    transitionFromEpoch: from.hostEpoch,
    transitionGeneration,
    transitionId,
    updatedAtMs: 22,
  });
  if (!activated.ok) throw new Error(`activation refused: ${activated.reason}`);
  return activated.snapshot;
}

it("fences disconnected, replaced, and stale host connections", async () => {
  const storage = await newStorage();
  provisionAndRegister(storage);

  expect(disconnect(storage, DEVICE, 50).ok).toBe(true);
  expect(register(storage, { ...DEVICE, instanceId: "different-device-instance" }, 51)).toEqual({
    ok: false,
    reason: "wrong-instance",
  });
  const currentDevice = { ...DEVICE, connectionId: "device-connection-2" };
  expect(register(storage, currentDevice, 52).ok).toBe(true);
  expect(disconnect(storage, DEVICE, 53)).toEqual({ ok: false, reason: "wrong-connection" });
  expect(storage.getLiveHostControl()).toMatchObject({
    admissionState: "open",
    registeredConnectionId: "device-connection-2",
  });

  completeTransition(storage, currentDevice, SERVICE, "disconnect-fence");
  expect(disconnect(storage, currentDevice, 54)).toEqual({ ok: false, reason: "wrong-mode" });
  expect(storage.getLiveHostControl()).toMatchObject({
    admissionState: "open",
    configuredMode: "service",
    hostEpoch: 2,
  });
  expect(disconnect(storage, SERVICE, 55).ok).toBe(true);
  expect(register(storage, DEVICE, 56)).toEqual({ ok: false, reason: "wrong-mode" });
});
