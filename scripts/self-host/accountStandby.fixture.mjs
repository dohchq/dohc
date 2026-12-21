import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export const postgresImage = "postgres:17.9-alpine";

export async function until(label, probe, timeout = 15000) {
  const end = Date.now() + timeout;
  do {
    const result = await probe();
    if (result) return result;
    await delay(50);
  } while (Date.now() < end);
  assert.fail("Timed out waiting for " + label);
}

// The two clusters get different anonymous data volumes. Only the upstream publishes
// a loopback port. The replica's only network is this pair's internal Docker network.
export async function replicate({ docker, id, admin, query, cleanup, streamPassword }) {
  const network = "dohc-accounts-" + randomUUID();
  const label = "dohc.recovery=" + network;
  docker("network", "create", "--internal", "--label", label, network);
  cleanup.push(() => docker("network", "rm", network));
  docker("network", "connect", "--alias", "upstream", network, id);
  let connected = true;
  function disconnect() {
    if (!connected) return;
    docker("network", "disconnect", network, id);
    connected = false;
  }
  cleanup.push(disconnect);
  await admin("CREATE ROLE drill_stream LOGIN REPLICATION PASSWORD '" + streamPassword + "'");
  docker(
    "exec",
    "--user",
    "postgres",
    id,
    "sh",
    "-ec",
    'echo "host replication drill_stream all scram-sha-256" >> "$PGDATA/pg_hba.conf"',
  );
  await admin("SELECT pg_reload_conf()");
  await admin("ALTER DATABASE current_accounts SET synchronous_commit = remote_apply");
  const standby = docker(
    "run",
    "--detach",
    "--pull=never",
    "--label",
    label,
    "--network",
    network,
    "--user",
    "postgres",
    "-e",
    "PGPASSWORD",
    "--entrypoint",
    "sh",
    postgresImage,
    "-ec",
    'chmod 700 "$PGDATA"; pg_basebackup -R -D "$PGDATA" -c fast -X stream -d "host=upstream user=drill_stream application_name=recovery_copy"; exec postgres -D "$PGDATA"',
  );
  cleanup.push(() => docker("rm", "--force", "--volumes", standby));
  const read = (statement) =>
    docker(
      "exec",
      "--user",
      "postgres",
      standby,
      "psql",
      "-XqAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-d",
      "current_accounts",
      "-c",
      statement,
    );
  const streaming = async () =>
    (
      await admin(
        "select * from pg_stat_replication where application_name='recovery_copy' and state='streaming'",
      )
    )[0];
  await until(
    "the replica to accept reads",
    () =>
      docker("exec", standby, "sh", "-ec", "if pg_isready -q -U postgres; then echo ready; fi") ===
      "ready",
    90000,
  );
  await until("the physical standby to stream", streaming, 90000);
  await admin("ALTER SYSTEM SET synchronous_standby_names = 'FIRST 1 (recovery_copy)'");
  await admin("SELECT pg_reload_conf()");
  await until(
    "a named synchronous receiver",
    async () => (await streaming())?.sync_state === "sync",
  );
  const settings = await query(
    "current_accounts",
    `SELECT current_setting('synchronous_commit') AS mode,
    current_setting('synchronous_standby_names') AS copies, current_setting('fsync') AS fsync,
    current_setting('full_page_writes') AS full_pages`,
  );
  assert.deepEqual(settings, [
    { mode: "remote_apply", copies: "FIRST 1 (recovery_copy)", fsync: "on", full_pages: "on" },
  ]);
  assert.equal(read("select status from pg_stat_wal_receiver"), "streaming");
  assert.equal(read("show fsync"), "on");
  const lineage =
    "(pg_control_system()).system_identifier::text AS system_id, (pg_control_checkpoint()).timeline_id AS timeline";
  async function position() {
    return (await admin("SELECT " + lineage + ",pg_current_wal_flush_lsn() AS lsn"))[0];
  }
  async function pause() {
    read("SELECT pg_wal_replay_pause()");
    await until(
      "paused WAL replay",
      () => read("SELECT pg_get_wal_replay_pause_state()") === "paused",
    );
  }
  function resume() {
    read("SELECT pg_wal_replay_resume()");
  }
  async function detach() {
    disconnect();
    // A cut network can leave the old WAL sender waiting for TCP timeout.
    await admin(
      "select pg_terminate_backend(pid) from pg_stat_replication where usename='drill_stream' and application_name='recovery_copy'",
    );
    await until("a disconnected standby", async () => !(await streaming()));
  }
  // This client witness lives outside both databases. Never promote a replica in the drill.
  function evidence(owner, removed) {
    for (const value of [owner.session, owner.user, removed.session])
      assert.match(value, /^[A-Za-z0-9_-]+$/);
    return JSON.parse(
      read(`SELECT row_to_json(e) FROM (SELECT ${lineage},pg_is_in_recovery() AS read_only,
      pg_last_wal_replay_lsn() AS lsn, (SELECT namespace FROM public.dohc_recovery_binding) AS namespace,
      EXISTS(SELECT FROM "session" WHERE id='${owner.session}' AND "userId"='${owner.user}') AS retained,
      EXISTS(SELECT FROM "session" WHERE id='${removed.session}') AS ended_device_present) e`),
    );
  }
  function losePrimary() {
    docker("kill", "--signal", "KILL", id);
    assert.equal(docker("inspect", "--format", "{{.State.Running}}", id), "false");
    connected = false;
  }
  return { pause, resume, position, detach, evidence, losePrimary };
}

function offset(lsn) {
  assert.match(lsn, /^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/);
  const [high, low] = lsn.split("/");
  return BigInt("0x" + high) * 2n ** 32n + BigInt("0x" + low);
}

export function current(copy, witness) {
  return (
    copy.read_only === true &&
    typeof witness.system_id === "string" &&
    Number.isSafeInteger(witness.timeline) &&
    typeof witness.namespace === "string" &&
    copy.system_id === witness.system_id &&
    copy.timeline === witness.timeline &&
    copy.namespace === witness.namespace &&
    copy.lsn !== null &&
    offset(copy.lsn) >= offset(witness.lsn) &&
    copy.retained === true &&
    copy.ended_device_present === false
  );
}
