import { parseHostControlIdentifier, parseHostEpoch, type HostEpoch } from "./hostControl.js";

export const DEVICE_CONTROL_PATH = "/api/device-control";
export const DEVICE_CONTROL_PROTOCOL = "dohc-device-control-v1";

const limitNames = [
  "maxConnections",
  "maxHeaderBytes",
  "maxCredentialBytes",
  "maxPayloadBytes",
  "maxPendingBytes",
  "maxFragments",
  "maxBufferedChunks",
  "handshakeTimeoutMs",
  "heartbeatIntervalMs",
  "heartbeatTimeoutMs",
  "closeTimeoutMs",
] as const;

export type DeviceControlLimits = Readonly<Record<(typeof limitNames)[number], number>>;

function fields(value: unknown, names: readonly string[], message: string) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== names.length ||
    names.some((name) => !Object.hasOwn(value, name))
  )
    throw new TypeError(message);
  return value as Record<string, unknown>;
}

function positiveLimit(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647
  );
}

export function parseDeviceControlLimits(value: unknown): DeviceControlLimits {
  const message = "Invalid device control limits.";
  const record = fields(value, limitNames, message);
  const limits = Object.fromEntries(
    limitNames.map((name) => {
      const limit = record[name];
      if (!positiveLimit(limit)) throw new TypeError(message);
      return [name, limit];
    }),
  ) as DeviceControlLimits;
  if (
    limits.maxCredentialBytes > limits.maxHeaderBytes ||
    limits.maxPayloadBytes + 16 > limits.maxPendingBytes ||
    limits.heartbeatIntervalMs + limits.heartbeatTimeoutMs > 2_147_483_647
  )
    throw new TypeError("Invalid device control limits.");
  return Object.freeze(limits);
}

export interface DeviceControlRegistration {
  readonly type: "registered";
  readonly mode: "device";
  readonly hostId: string;
  readonly hostEpoch: HostEpoch;
  readonly instanceId: string;
  readonly connectionId: string;
}

export function parseDeviceControlRegistration(value: unknown): DeviceControlRegistration {
  const record = fields(
    value,
    ["connectionId", "hostEpoch", "hostId", "instanceId", "mode", "type"],
    "Invalid control registration.",
  );
  if (record.type !== "registered" || record.mode !== "device")
    throw new TypeError("Invalid control registration.");
  return Object.freeze({
    type: "registered",
    mode: "device",
    hostId: parseHostControlIdentifier(record.hostId),
    hostEpoch: parseHostEpoch(record.hostEpoch),
    instanceId: parseHostControlIdentifier(record.instanceId),
    connectionId: parseHostControlIdentifier(record.connectionId),
  });
}

export interface DeviceLiveHostStart {
  readonly type: "liveHost.start";
  readonly version: 1;
  readonly relayNamespace: string;
  readonly host: Omit<DeviceControlRegistration, "type" | "mode">;
  readonly authToken: string;
  readonly receive: DeviceLiveHostReceive;
}

export function parseDeviceLiveHostStart(value: unknown): DeviceLiveHostStart {
  const row = fields(
    value,
    ["authToken", "host", "receive", "relayNamespace", "type", "version"],
    "Invalid live host start.",
  );
  if (
    row.type !== "liveHost.start" ||
    row.version !== 1 ||
    typeof row.authToken !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(row.authToken)
  )
    throw new TypeError("Invalid live host start.");
  const hostFields = fields(
    row.host,
    ["connectionId", "hostEpoch", "hostId", "instanceId"],
    "Invalid live host start.",
  );
  const {
    type: _type,
    mode: _mode,
    ...host
  } = parseDeviceControlRegistration({ ...hostFields, type: "registered", mode: "device" });
  return Object.freeze({
    type: "liveHost.start",
    version: 1,
    relayNamespace: parseHostControlIdentifier(row.relayNamespace),
    host: Object.freeze(host),
    authToken: row.authToken,
    receive: parseDeviceLiveHostReceive(row.receive),
  });
}

export interface DeviceLiveHostReceive {
  readonly maxPayloadBytes: number;
  readonly maxPendingBytes: number;
}
export function parseDeviceLiveHostReceive(value: unknown): DeviceLiveHostReceive {
  const row = fields(
    value,
    ["maxPayloadBytes", "maxPendingBytes"],
    "Invalid device receive window.",
  );
  if (
    !positiveLimit(row.maxPayloadBytes) ||
    !positiveLimit(row.maxPendingBytes) ||
    row.maxPayloadBytes + 16 > row.maxPendingBytes
  )
    throw new TypeError("Invalid device receive window.");
  return Object.freeze({
    maxPayloadBytes: row.maxPayloadBytes,
    maxPendingBytes: row.maxPendingBytes,
  });
}
export function deviceLiveHostReceive(
  limits: DeviceLiveHostReceive,
  peer: DeviceLiveHostReceive = limits,
): DeviceLiveHostReceive {
  return parseDeviceLiveHostReceive({
    maxPayloadBytes: Math.min(limits.maxPayloadBytes, peer.maxPayloadBytes),
    maxPendingBytes: Math.min(limits.maxPendingBytes, peer.maxPendingBytes),
  });
}
export function parseDeviceLiveHostTransport(value: unknown): {
  readonly type: "liveHost.transport";
  readonly version: 1;
  readonly receive: DeviceLiveHostReceive;
} {
  const row = fields(value, ["receive", "type", "version"], "Invalid live host transport.");
  if (row.type !== "liveHost.transport" || row.version !== 1)
    throw new TypeError("Invalid live host transport.");
  return Object.freeze({
    type: "liveHost.transport",
    version: 1,
    receive: parseDeviceLiveHostReceive(row.receive),
  });
}

export function parseDeviceLiveHostCredit(value: unknown): number {
  const row = fields(value, ["receivedBytes", "type", "version"], "Invalid device credit.");
  if (row.type !== "liveHost.credit" || row.version !== 1)
    throw new TypeError("Invalid device credit.");
  const total = row.receivedBytes;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total <= 0)
    throw new TypeError("Invalid device credit.");
  return total;
}
