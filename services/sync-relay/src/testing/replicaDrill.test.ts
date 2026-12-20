import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, renameSync, rmSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, vi } from "vitest";
import { initializeRelayDeployment, openRelayDeployment } from "../relayDeployment";
import {
  checkReplica,
  confirmedPoint,
  isolatedAndSuspended,
  mount,
  probeIsolatedWriter,
  requireObservation,
} from "./replicaDrill";

function observation(node: 0 | 1) {
  const uuid = randomUUID();
  const fs = {
    target: mount,
    fsroot: "/",
    fstype: "ext4",
    uuid,
    "maj:min": "147:77",
    options: "rw,relatime",
  };
  const ids = node === 0 ? [1, 2] : [2, 0];
  const config = {
    resource: "dohc-recovery-lab",
    options: {
      "auto-promote": false,
      quorum: "majority",
      "quorum-minimum-redundancy": "2",
      "on-no-quorum": "suspend-io",
      "on-no-data-accessible": "suspend-io",
    },
    _this_host: {
      "node-id": node,
      volumes: [
        { volume_nr: 0, device_minor: 77, disk: { "disk-flushes": true, "md-flushes": true } },
      ],
    },
    connections: ids.map((id) => ({
      _peer_node_id: id,
      net: { protocol: "C", "allow-two-primaries": false },
    })),
  };
  const status = {
    name: config.resource,
    "node-id": node,
    role: "Primary",
    suspended: false,
    "force-io-failures": false,
    "write-ordering": "flush",
    devices: [{ volume: 0, minor: 77, quorum: true, client: false, "disk-state": "UpToDate" }],
    connections: ids.map((id) => ({
      "peer-node-id": id,
      "peer-role": id === 0 ? "Unknown" : "Secondary",
      "connection-state": id === 0 ? "Connecting" : "Connected",
      peer_devices: [
        {
          volume: 0,
          "peer-client": false,
          "peer-disk-state": "UpToDate",
          "replication-state": "Established",
          "out-of-sync": 0,
        },
      ],
    })),
  };
  return {
    fs,
    config,
    status,
    check: () => checkReplica(node, uuid, [status], [config], { filesystems: [fs] }),
  };
}

it("requires the named replicated volume, durable settings, quorum and a current second disk", () => {
  observation(0).check();
  observation(1).check();
  for (const change of [
    ({ fs }) => (fs["maj:min"] = "8:77"),
    ({ fs }) => (fs.options = "rw,nobarrier"),
    ({ fs }) => (fs.fsroot = "/old"),
    ({ status }) => (status.devices[0].quorum = false),
    ({ status }) => (status.devices[0]["disk-state"] = "Outdated"),
    ({ status }) => (status.suspended = true),
    ({ status }) => (status["write-ordering"] = "drain"),
    ({ status }) => (status.connections[0].peer_devices[0]["peer-disk-state"] = "Inconsistent"),
    ({ status }) => (status.connections[0].peer_devices[0]["out-of-sync"] = 1),
    ({ status }) => (status.connections[1]["peer-role"] = "Primary"),
    ({ status }) => (status.connections[1]["connection-state"] = "Connected"),
    ({ config }) => (config.connections[1].net.protocol = "A"),
    ({ config }) => (config.connections[0].net["allow-two-primaries"] = true),
    ({ config }) => (config.options["auto-promote"] = true),
    ({ config }) => (config.options["quorum-minimum-redundancy"] = "1"),
    ({ config }) => (config._this_host.volumes[0].disk["disk-flushes"] = false),
  ] satisfies ((input: ReturnType<typeof observation>) => unknown)[]) {
    const input = observation(1);
    change(input);
    assert.throws(input.check);
  }
});

it.each(["StandAlone", "Connecting"])(
  "reports an unsafe isolated writer immediately with peers %s",
  (state) => {
    const { status } = observation(0);
    status.connections[0]["connection-state"] = state;
    assert.equal(isolatedAndSuspended(status), false);
    status.connections[1]["connection-state"] = state;
    assert.throws(() => isolatedAndSuspended(status), /UNSAFE/);
    status.devices[0].quorum = false;
    assert.throws(() => isolatedAndSuspended(status), /UNSAFE/);
    assert.equal(
      isolatedAndSuspended({ ...status, suspended: true, "suspended-quorum": true }),
      true,
    );
  },
);

it("invalidates a cold order run and logs errors and both kinds of success before cleanup", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const order = vi.fn(() => "replayed" as const);
    await assert.rejects(
      probeIsolatedWriter("repeat-order", order, performance.now() - 30000),
      /warm/,
    );
    assert.equal(order.mock.calls.length, 0);
    await assert.rejects(
      probeIsolatedWriter("repeat-order", order, performance.now()),
      /REPLAYED EARLIER CONFIRMATION/,
    );
    await assert.rejects(
      probeIsolatedWriter("new-order", () => "accepted", performance.now()),
      /NEW CONFIRMATION/,
    );
    const failure = new Error("fixture I/O failure");
    await assert.rejects(
      probeIsolatedWriter("repeat-edit", () => {
        throw failure;
      }),
      failure,
    );
    assert.equal(log.mock.calls.at(-1)?.at(-1), failure);
  } finally {
    log.mockRestore();
  }
});

it("an old copy of both stores passes local opening but fails the recorded confirmation", () => {
  const directory = mkdtempSync(join(tmpdir(), "relay-replica-"));
  const root = join(directory, "work");
  const configPath = join(root, "deployment.json");
  try {
    initializeRelayDeployment({
      configPath,
      relayPath: join(root, "volume", "relay.sqlite"),
      continuityDirectory: join(root, "continuity"),
    });
    openRelayDeployment(configPath).storage.close();
    cpSync(root, join(directory, "prior"), { recursive: true });
    const { storage } = openRelayDeployment(configPath);
    try {
      storage.workspaces.claim({ workspaceId: "fictional", ownerUserId: "owner", createdAtMs: 1 });
    } finally {
      storage.close();
    }
    const witnessed = confirmedPoint(root);
    renameSync(root, join(directory, "withheld"));
    renameSync(join(directory, "prior"), root);
    const old = confirmedPoint(root);
    assert.equal(old.namespace, witnessed.namespace);
    assert.equal(old.generation, witnessed.generation);
    assert.notEqual(old.nonce, witnessed.nonce);
    assert.throws(() => requireObservation(root, witnessed), /does not match the last observation/);
    // Characterize the local continuity check only after the independent comparison.
    openRelayDeployment(configPath).storage.close();
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
