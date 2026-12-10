import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readDeviceLiveHostConfig, readRelayDeviceDeliveryConfig } from "./deviceLiveHostConfig.js";
import { connectDeviceHost } from "./deviceHostConnect.js";
import { createDeviceHostCredential } from "./deviceHostCredential.js";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const limits = {
  maxConnections: 2,
  maxHeaderBytes: 8192,
  maxCredentialBytes: 4096,
  maxPayloadBytes: 4096,
  maxPendingBytes: 8192,
  maxFragments: 8,
  maxBufferedChunks: 8,
  handshakeTimeoutMs: 1000,
  heartbeatIntervalMs: 1000,
  heartbeatTimeoutMs: 1000,
  closeTimeoutMs: 100,
};

it("accepts only explicit canonical reader files from the device delivery configuration", () => {
  const run = fixture();
  const reader = {
    node: resolve(process.execPath),
    bundle: join(run.value.workspaces[0]!.root, "reader.cjs"),
    manifest: join(run.value.workspaces[0]!.root, "manifest.json"),
  };
  writeFileSync(reader.bundle, "reader");
  writeFileSync(reader.manifest, "{}");
  expect(readDeviceLiveHostConfig(run.write(run.value), limits).reader).toBeUndefined();
  expect(readDeviceLiveHostConfig(run.write({ ...run.value, reader }), limits).reader).toEqual(
    reader,
  );
  for (const bad of [
    null,
    {},
    JSON.stringify(reader),
    { ...reader, extra: true },
    { ...reader, node: "relative-node" },
    { ...reader, bundle: "relative-reader.cjs" },
    { ...reader, manifest: join(run.value.workspaces[0]!.root, "missing.json") },
    { ...reader, bundle: run.value.workspaces[0]!.root },
  ]) {
    expect(() =>
      readDeviceLiveHostConfig(run.write({ ...run.value, reader: bad }), limits),
    ).toThrow();
  }
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dohc-device-config-"));
  roots.push(root);
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const file = join(root, "config.json");
  const value = {
    version: 1,
    engineExecutable: resolve(process.execPath),
    hostId: "host",
    hostEpoch: 1,
    instanceId: "instance",
    workspaces: [{ root: workspace, workspaceId: "workspace", maxRegistrations: 2 }],
    maxQueuedBytes: 4_000_000,
    shutdownGraceMs: 1000,
    ingress: {
      aggregateBytes: 400_000_000,
      applicationWorkingReserveBytes: 1_000_000,
      maxUploads: 2,
      uploadDeadlineMs: 1000,
    },
  };
  return {
    file,
    value,
    write(value: unknown) {
      writeFileSync(file, JSON.stringify(value));
      return file;
    },
  };
}
it("validates the complete private device configuration before opening a connection", () => {
  const run = fixture();
  expect(readDeviceLiveHostConfig(run.write(run.value), limits)).toEqual(run.value);
  for (const value of [
    { ...run.value, engineExecutable: "relative.exe" },
    { ...run.value, workspaces: [] },
    { ...run.value, workspaces: [...run.value.workspaces, ...run.value.workspaces] },
    { ...run.value, maxQueuedBytes: 10 },
    ...[undefined, 0, -1, 1.5, Infinity, 2_147_483_648].map((shutdownGraceMs) => ({
      ...run.value,
      shutdownGraceMs,
    })),
    { ...run.value, ingress: { ...run.value.ingress, maxUploads: 0 } },
    { ...run.value, command: "extra" },
  ]) {
    expect(() => readDeviceLiveHostConfig(run.write(value), limits)).toThrow();
  }
  const credential = createDeviceHostCredential("different-host", parseHostEpoch(1));
  expect(() =>
    connectDeviceHost({
      url: "wss://unreachable.invalid/api/device-control",
      credential,
      limits,
      deliveryConfigPath: run.write(run.value),
      onRegistered() {},
    }),
  ).toThrow("does not match the credential");
});

it("rejects relay queues smaller than an advertised payload before connecting", () => {
  const run = fixture();
  const wide = { ...limits, maxPayloadBytes: 4_194_304, maxPendingBytes: 4_194_320 };
  const value = {
    version: 1,
    workspaceIds: ["workspace"],
    maxQueuedBytes: wide.maxPayloadBytes + 15,
    maxActiveDrains: 2,
    client: {
      aggregateBytes: 200_000_000,
      maxUploads: 2,
      connectTimeoutMs: 1000,
      requestDeadlineMs: 1000,
      maxFrameBytes: 1_048_576,
    },
  };
  expect(() => readRelayDeviceDeliveryConfig(run.write(value), wide)).toThrow(
    "Invalid device delivery limit.",
  );
  expect(
    readRelayDeviceDeliveryConfig(
      run.write({ ...value, maxQueuedBytes: wide.maxPayloadBytes + 16 }),
      wide,
    ).maxQueuedBytes,
  ).toBe(wide.maxPayloadBytes + 16);
});
