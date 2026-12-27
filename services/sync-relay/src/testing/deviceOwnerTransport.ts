import type { WebSocket } from "ws";
import { EngineClient } from "@dohc/workspace-engine-client/daemon";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import type { DeviceControlLimits } from "@dohc/live-session-contract/device-control";
import { DeviceEngineConnection } from "../deviceEngineConnection.js";
import {
  startExistingOwnerDeviceTransport,
  type ExistingOwnerDeviceConfig,
} from "../deviceExistingOwnerTransport.js";

export async function deviceOwnerTransport(
  options: Pick<ExistingOwnerDeviceConfig, "client" | "workspaces" | "ownerFor" | "sync">,
) {
  let transport!: ReturnType<typeof startExistingOwnerDeviceTransport>,
    connection: DeviceEngineConnection | undefined;
  const started = Promise.withResolvers<EngineClient>();
  const limits = { maxPayloadBytes: 4096, maxPendingBytes: 2_000_000 } as DeviceControlLimits;
  const start = {
    type: "liveHost.start" as const,
    version: 1 as const,
    relayNamespace: "namespace",
    authToken: "A".repeat(43),
    host: {
      hostId: "host",
      hostEpoch: parseHostEpoch(1),
      instanceId: "instance",
      connectionId: "connection",
    },
    receive: limits,
  };
  const device = {
    readyState: 1,
    bufferedAmount: 0,
    send(bytes: Buffer, options: { binary: boolean }, done: () => void) {
      setImmediate(() => {
        if (options.binary) connection!.receive(bytes);
        else {
          const value = JSON.parse(bytes.toString());
          if (value.type === "liveHost.transport") {
            connection = new DeviceEngineConnection(
              relay,
              limits,
              value.receive,
              2_000_000,
              () => undefined,
            );
            const peer = new EngineClient(connection, {
              authToken: start.authToken,
              protocolVersion: 2,
              capabilities: ["blobs"],
              maxFrameBytes: 1_048_576,
              privateLiveApplication: { aggregateBytes: 200_000_000, maxUploads: 2 },
            });
            started.resolve(peer);
          } else connection!.credit(value.receivedBytes);
        }
        done();
      });
    },
  } as unknown as WebSocket;
  const relay = {
    readyState: 1,
    bufferedAmount: 0,
    send(bytes: Buffer, options: { binary: boolean }, done: () => void) {
      queueMicrotask(() => {
        if (options.binary) transport.receive(bytes);
        else transport.credit(JSON.parse(bytes.toString()).receivedBytes);
        done();
      });
    },
  } as unknown as WebSocket;
  transport = startExistingOwnerDeviceTransport({
    config: {
      ...options,
      maxQueuedBytes: 2_000_000,
      maxFrameBytes: 1_048_576,
      maxUploads: 2,
      maxRegistrations: 1,
      aggregateBytes: 200_000_000,
      maxAdoptionBytes: 1_000_000,
      maxAdoptionEvents: 10,
      requestDeadlineMs: 30_000,
    },
    start,
    ws: device,
    limits,
    stop: () => connection?.close(),
  });
  const peer = await started.promise;
  return {
    peer,
    async close() {
      await transport.close();
      peer.close();
    },
  };
}
