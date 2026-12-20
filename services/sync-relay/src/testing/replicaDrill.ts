// Disposable Linux fixture only. No mounting, promotion, force, service startup or traffic.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const resource = "dohc-recovery-lab";
export const mount = "/mnt/dohc-recovery-lab";
const observer = "/mnt/dohc-observer";
const file = join(observer, "last-confirmed.json");

type Fields = Record<string, unknown>;
type Resource = Fields & {
  "write-ordering": string;
  devices: Fields[];
  connections: (Fields & { "connection-state": string; peer_devices: Fields[] })[];
};
type Configuration = Fields & {
  options: Fields;
  _this_host: Fields & { volumes: (Fields & { disk: Fields })[] };
  connections: (Fields & { net: Fields })[];
};

// Inspect the live kernel configuration as well as the status. With internal metadata
// the underlying device can have the very same filesystem UUID as the DRBD device.
export function checkReplica(
  node: 0 | 1,
  uuid: string,
  status: Resource[],
  configuration: Configuration[],
  mounts: { filesystems: (Fields & { options: string })[] },
) {
  assert.match(uuid, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  assert.equal(mounts.filesystems.length, 1);
  const fs = mounts.filesystems[0];
  assert.equal(fs.target, mount);
  assert.equal(fs.fsroot, "/");
  assert.equal(fs.fstype, "ext4");
  assert.equal(fs.uuid, uuid);
  assert.equal(fs["maj:min"], "147:77");
  assert.ok(fs.options.split(",").includes("rw"));
  assert.doesNotMatch(fs.options, /(?:^|,)(?:nobarrier|barrier=0)(?:,|$)/);
  assert.equal(configuration.length, 1);
  const config = configuration[0];
  assert.equal(config.resource, resource);
  assert.equal(config._this_host["node-id"], node);
  assert.equal(config._this_host.volumes.length, 1);
  const volume = config._this_host.volumes[0];
  assert.equal(volume.volume_nr, 0);
  assert.equal(volume.device_minor, 77);
  assert.equal(volume.disk["disk-flushes"], true);
  assert.equal(volume.disk["md-flushes"], true);
  assert.equal(config.options["auto-promote"], false);
  assert.equal(config.options.quorum, "majority");
  assert.equal(config.options["quorum-minimum-redundancy"], "2");
  assert.equal(config.options["on-no-quorum"], "suspend-io");
  assert.equal(config.options["on-no-data-accessible"], "suspend-io");
  assert.equal(status.length, 1);
  const local = status[0];
  assert.equal(local.name, resource);
  assert.equal(local["node-id"], node);
  assert.equal(local.role, "Primary");
  assert.equal(local.suspended, false);
  assert.equal(local["force-io-failures"], false);
  assert.match(local["write-ordering"], /^(flush|barrier)$/);
  assert.equal(local.devices.length, 1);
  const disk = local.devices[0];
  assert.equal(disk.volume, 0);
  assert.equal(disk.minor, 77);
  assert.equal(disk.quorum, true);
  assert.equal(disk.client, false);
  assert.equal(disk["disk-state"], "UpToDate");
  assert.equal(local.connections.length, 2);
  assert.equal(config.connections.length, 2);
  // Node 1 must hold a copy at confirmation. Node 2 must be current before
  // verification on node 1, with the old writer (node 0) still disconnected.
  for (const id of node === 0 ? [1, 2] : [2, 0]) {
    const net = config.connections.find((p) => p._peer_node_id === id)?.net;
    assert.ok(net);
    assert.equal(net.protocol, "C");
    assert.equal(net["allow-two-primaries"], false);
    const peer = local.connections.find((p) => p["peer-node-id"] === id);
    assert.ok(peer);
    assert.notEqual(peer["peer-role"], "Primary");
    if (id === 0 || (id === 2 && node === 0 && peer["connection-state"] !== "Connected")) {
      assert.equal(peer["peer-role"], "Unknown");
      assert.match(peer["connection-state"], /^(Connecting|StandAlone|Unconnected)$/);
      continue;
    }
    assert.equal(peer["connection-state"], "Connected");
    assert.equal(peer["peer-role"], "Secondary");
    assert.equal(peer.peer_devices.length, 1);
    const copy = peer.peer_devices[0];
    assert.equal(copy.volume, 0);
    assert.equal(copy["peer-client"], false);
    assert.equal(copy["peer-disk-state"], "UpToDate");
    assert.equal(copy["replication-state"], "Established");
    assert.equal(copy["out-of-sync"], 0);
  }
}

const json = (tool: string, ...args: string[]) =>
  JSON.parse(execFileSync(tool, args, { encoding: "utf8", timeout: 10000 }));
const status = (): Resource[] => json("drbdsetup", "status", resource, "--json");

export function isolatedAndSuspended(local: Resource) {
  assert.equal(local.name, resource);
  assert.equal(local["node-id"], 0);
  assert.equal(local.role, "Primary");
  assert.equal(local.devices.length, 1);
  assert.equal(local.devices[0].volume, 0);
  assert.equal(local.devices[0].minor, 77);
  const states = local.connections.map((peer) => peer["connection-state"]);
  if (states.includes("Connected")) return false;
  const quorum = local.devices[0].quorum;
  if (local.suspended !== true || local["suspended-quorum"] !== true || quorum !== false)
    assert.fail(
      `UNSAFE: isolated primary lacks quorum suspension. Peer states=[${states}], quorum=${quorum}, suspended=${local.suspended}, suspended-quorum=${local["suspended-quorum"]}`,
    );
  return true;
}

type Reply = "accepted" | "replayed" | "refused" | "retry";

// The supervisor retires idle workers after 30 s. Leave time for admission.
const warmWindowMs = 25_000;
export async function probeIsolatedWriter(
  mode: string,
  request: () => Reply | Promise<Reply>,
  warmedAt?: number,
) {
  try {
    if (mode !== "repeat-edit")
      assert.ok(
        warmedAt !== undefined && performance.now() - warmedAt < warmWindowMs,
        "The warm order window expired. Repeat with a fresh fixture.",
      );
    const reply = await request();
    if (reply === "replayed") assert.fail("REPLAYED EARLIER CONFIRMATION while isolated");
    if (reply === "accepted") assert.fail("NEW CONFIRMATION while isolated");
    console.log(mode, reply);
  } catch (error) {
    // Teardown may hang on the suspended disk before Vitest reports this result.
    console.error(mode, "Isolated probe failed", error);
    throw error;
  }
}

export async function waitForPartition(warmedAt?: number) {
  const fault = process.env.DOHC_LAB_FAULT;
  assert.ok(fault === "orderly" || fault === "abrupt", "Set DOHC_LAB_FAULT to orderly or abrupt");
  const [before] = status();
  assert.equal(before.connections.length, 2);
  assert.ok(
    before.connections.every((p) => p["connection-state"] === "Connected"),
    "Start with both peers connected",
  );
  const deadline = warmedAt === undefined ? performance.now() + 120000 : warmedAt + warmWindowMs;
  console.log(
    fault === "orderly"
      ? "Orderly disconnect: cleanly disconnect one peer at a time."
      : "Abrupt partition: interrupt both replication links together without DRBD disconnect.",
  );
  try {
    do {
      // DRBD collects flags, devices and connections separately. Once both
      // links disappear, re-read without delay before judging suspension.
      const [local] = status();
      if (
        !local.connections.some((peer) => peer["connection-state"] === "Connected") &&
        isolatedAndSuspended(status()[0])
      ) {
        console.log(fault, "Primary suspended for lack of quorum. Starting the request.");
        return;
      }
      await delay(250);
    } while (performance.now() < deadline);
    assert.fail(
      warmedAt === undefined
        ? "Isolation not observed. At least one peer still reported Connected."
        : "The warm order window expired. Repeat with a fresh fixture.",
    );
  } catch (error) {
    console.error(fault, error);
    throw error;
  }
}

export function checkLab(node: 0 | 1) {
  assert.equal(process.platform, "linux");
  for (const path of [observer, mount]) assert.equal(realpathSync(path), path);
  assert.notEqual(statSync(observer).dev, statSync(dirname(observer)).dev);
  assert.notEqual(statSync(observer).dev, statSync(mount).dev);
  checkReplica(
    node,
    process.env.DOHC_LAB_UUID ?? "",
    status(),
    json("drbdsetup", "show", resource, "--json", "--show-defaults"),
    json(
      "findmnt",
      "--json",
      "--mountpoint",
      mount,
      "--output",
      "TARGET,FSROOT,FSTYPE,UUID,MAJ:MIN,OPTIONS",
    ),
  );
}

function marker(path: string, sql: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare(sql).all();
    assert.equal(rows.length, 1);
    return { ...rows[0] };
  } finally {
    db.close();
  }
}

// The test performs no more writes between the last observation and the cut.
// Intentionally reject even a newer state. This is not a general rollback detector.
export function confirmedPoint(root: string) {
  const config = JSON.parse(readFileSync(join(root, "deployment.json"), "utf8"));
  assert.equal(config.relayPath, join(root, "volume", "relay.sqlite"));
  assert.equal(config.continuityDirectory, join(root, "continuity"));
  for (const path of [
    root,
    join(root, "deployment.json"),
    config.relayPath,
    config.continuityDirectory,
    join(config.continuityDirectory, "continuity.sqlite"),
    join(config.continuityDirectory, "lock.sqlite"),
  ]) {
    const canonical = realpathSync(path);
    assert.ok(
      canonical === path ||
        (process.platform === "win32" && canonical.toLowerCase() === path.toLowerCase()),
    );
    assert.equal(statSync(path).dev, statSync(dirname(root)).dev);
  }
  const point = marker(
    config.relayPath,
    "select namespace,generation,stamp,nonce from sync_relay_continuity",
  );
  assert.equal(point.namespace, config.namespace);
  assert.equal(point.generation, config.generation);
  assert.deepEqual(
    point,
    marker(
      join(config.continuityDirectory, "continuity.sqlite"),
      "select namespace,generation,confirmed_stamp as stamp,confirmed_nonce as nonce from continuity",
    ),
  );
  return point;
}

export function recordResults(root: string, results: unknown) {
  checkLab(0);
  assert.equal(dirname(root), mount);
  const data = JSON.stringify({ root, point: confirmedPoint(root), results });
  writeFileSync(file, data, {
    mode: 0o600,
    flag: "wx",
    flush: true,
  });
  const dir = openSync(observer, "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
  return createHash("sha256").update(data).digest("hex");
}

export function requireObservation(root: string, observed: unknown) {
  assert.deepEqual(
    confirmedPoint(root),
    observed,
    "The copy does not match the last observation. Keep the lab fenced.",
  );
}

export function readResults() {
  checkLab(1);
  assert.equal(realpathSync(file), file);
  const data = readFileSync(file, "utf8");
  assert.equal(createHash("sha256").update(data).digest("hex"), process.env.DOHC_LAB_OBSERVATION);
  const { root, point, results } = JSON.parse(data);
  assert.match(root, /^\/mnt\/dohc-recovery-lab\/dohc-baseline-storage-[A-Za-z0-9]{6}$/);
  requireObservation(root, point);
  return { root, results };
}
