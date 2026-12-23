import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { accountStoreGuard } from "../../packages/workspace-auth/src/accountStore.ts";
import { pairedRelayMatches } from "../../tools/self-host/entrypoint.mjs";
import { current, postgresImage, replicate, until } from "./accountStandby.fixture.mjs";

// Run from the checkout root with freshly built service bundles and a local postgres:17.9-alpine.
// No operator env file, dev database, SMTP transport, test bearer or device approval shortcut.
const relay = "services/sync-relay/dist/main.js";
const accounts = "services/workspace-api/dist/main.js";
const migrate = "scripts/migrate-postgres.mjs";
const entry = "tools/self-host/entrypoint.mjs";
const loopback = "127.0.0.1";
const commandOptions = { windowsHide: true, encoding: "utf8", timeout: 30000 };

function run(env, args, refusal) {
  const result = spawnSync(process.execPath, args, { ...commandOptions, env });
  assert.ifError(result.error);
  assert.equal(result.status, refusal ? 1 : 0, args[0]);
  if (refusal) {
    assert.match(result.stderr, refusal);
    assert.doesNotMatch(result.stdout, /LISTENING|listening on/);
  }
  return result.stdout.trim();
}

async function postgres(t) {
  const password = randomUUID();
  const streamPassword = randomUUID();
  const docker = (...args) =>
    execFileSync("docker", args, {
      ...commandOptions,
      env: { ...process.env, POSTGRES_PASSWORD: password, PGPASSWORD: streamPassword },
    }).trim();
  const endpoint = docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}");
  assert.match(endpoint, /^(npipe|unix):\/\//);
  if (process.env.DOCKER_HOST) assert.match(process.env.DOCKER_HOST, /^(npipe|unix):\/\//);
  const id = docker(
    "run",
    "-d",
    "--pull=never",
    "-p",
    "127.0.0.1::5432",
    "-e",
    "POSTGRES_PASSWORD",
    postgresImage,
  );
  const cleanup = [() => docker("rm", "--force", "--volumes", id)];
  t.after(() => {
    const errors = [];
    for (const task of cleanup.reverse())
      try {
        task();
      } catch (error) {
        errors.push(error);
      }
    if (errors.length) throw new AggregateError(errors, "Postgres drill cleanup failed");
  });
  const published = () => {
    const found = docker("port", id, "5432/tcp");
    assert.match(found, /^127\.0\.0\.1:\d+$/);
    return found;
  };
  let address = published();
  const url = (name) => "postgres://postgres:" + password + "@" + address + "/" + name;
  async function query(name, text, values) {
    const client = new pg.Client({
      connectionString: url(name),
      connectionTimeoutMillis: 3000,
      query_timeout: 20000,
    });
    try {
      await client.connect();
      return (await client.query(text, values)).rows;
    } finally {
      await client.end();
    }
  }
  const admin = (text) => query("postgres", text);
  async function ready() {
    const start = Date.now();
    for (;;) {
      try {
        await admin("select 1");
        break;
      } catch (error) {
        if (Date.now() - start > 90000) throw error;
        await delay(250);
      }
    }
  }
  await ready();
  // Ends every database process at once, then starts it again on the same disk, at a new port.
  // The host keeps running, so this does not test power loss.
  async function crash() {
    docker("kill", "--signal", "KILL", id);
    docker("start", id);
    address = published();
    await ready();
  }
  return { url, query, admin, docker, id, cleanup, streamPassword, crash };
}

async function service(entrypoint, env, pattern, work) {
  const child = spawn(process.execPath, [entrypoint], { windowsHide: true, env });
  const closed = once(child, "close");
  const deadline = setTimeout(() => child.kill("SIGKILL"), 45000);
  child.stderr.resume();
  let output = "";
  try {
    for await (const bytes of child.stdout.iterator({ destroyOnReturn: false })) {
      output += String(bytes);
      const match = pattern.exec(output);
      if (!match) continue;
      clearTimeout(deadline);
      child.stdout.resume();
      return await work("http://127.0.0.1:" + match[1]);
    }
    assert.fail(entrypoint + " exited before listening");
  } finally {
    clearTimeout(deadline);
    child.kill("SIGKILL");
    await closed;
  }
}

async function accountOrigin() {
  const probe = createServer().listen(0, loopback);
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return "http://127.0.0.1:" + port;
}

async function request(url, headers = {}, data, status = 200) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: { origin: new URL(url).origin, "content-type": "application/json", ...headers },
    ...(data ? { method: "POST", body: JSON.stringify(data) } : {}),
  });
  assert.equal(response.status, status, new URL(url).pathname);
  return response;
}

async function signIn(origin, credentials) {
  const auth = origin + "/api/auth";
  const signin = await request(auth + "/sign-in/email", {}, credentials);
  const browser = { cookie: signin.headers.get("set-cookie").split(";")[0] };
  const client = { client_id: "dohc-desktop" };
  const device = await (await request(auth + "/device/code", {}, client)).json();
  await request(auth + "/device?user_code=" + encodeURIComponent(device.user_code), browser);
  await request(auth + "/device/approve", browser, { userCode: device.user_code });
  const exchange = await request(
    auth + "/device/token",
    {},
    {
      ...client,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: device.device_code,
    },
  );
  const headers = { authorization: "Bearer " + (await exchange.json()).access_token };
  const current = await (await request(auth + "/get-session", headers)).json();
  assert.equal(current.user.emailVerified, true);
  return { user: current.user.id, session: current.session.id, headers };
}

async function deployment(t, { url, query }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dohc-accounts-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const disk = join(root, "disk"),
    continuity = join(disk, "continuity"),
    config = join(continuity, "deployment.json");
  const origin = await accountOrigin();
  const env = {
    SYSTEMROOT: process.env.SYSTEMROOT,
    TEMP: root,
    TMP: root,
    TMPDIR: root,
    NODE_ENV: "test",
    BETTER_AUTH_SECRET: randomUUID(),
    POSTGRES_URL: url("current_accounts"),
    WORKSPACE_API_PORT: new URL(origin).port,
    WORKSPACE_API_BASE_URL: origin,
    SYNC_RELAY_AUTH_BASE_URL: origin,
    SYNC_RELAY_PORT: "0",
    SYNC_RELAY_BIND: loopback,
    DOHC_RELAY_DEPLOYMENT_CONFIG: config,
  };
  const history = join(continuity, "history");
  run(env, [
    "services/sync-relay/dist/relay-deployment.js",
    "initialize",
    "--config",
    config,
    "--database",
    join(disk, "data", "sync-relay.sqlite"),
    "--continuity-directory",
    history,
  ]);
  const { namespace } = JSON.parse(readFileSync(config, "utf8"));
  const enroll = async (name, id) => {
    await query(
      name,
      "create table public.dohc_recovery_binding (singleton boolean primary key default true check (singleton), namespace uuid not null)",
    );
    await query(name, "insert into public.dohc_recovery_binding(namespace) values ($1)", [id]);
  };
  const paired = { ...env, DOHC_RECOVERY_NAMESPACE: namespace };
  const api = (work) => service(accounts, paired, /listening on 127\.0\.0\.1:(\d+)/, work);
  const serve = (work) =>
    service(relay, paired, /SYNC_RELAY_LISTENING host=127\.0\.0\.1 port=(\d+)/, work);
  const credentials = { email: "fictional@dohc.test", password: randomUUID() };
  async function devices() {
    const [owner, removed] = await api(async (host) => {
      await request(host + "/api/auth/sign-up/email", {}, { ...credentials, name: "Fictional" });
      const { messages } = await (await request(host + "/test/email/messages")).json();
      const token = /verify-email\?token=([^&\s]+)/.exec(messages[0].text)[1];
      await request(host + "/api/auth/verify-email?token=" + token);
      return [await signIn(host, credentials), await signIn(host, credentials)];
    });
    assert.equal(owner.user, removed.user);
    assert.notEqual(owner.session, removed.session);
    return { owner, removed };
  }
  return {
    root,
    disk,
    continuity,
    config,
    env,
    history,
    namespace,
    enroll,
    paired,
    api,
    serve,
    credentials,
    devices,
  };
}
test(
  "account identity, sign-in and session revocation across a restart and an isolated cold replacement",
  {
    skip: process.env.DOHC_RECOVERY_DRILL !== "1",
    timeout: 300000,
  },
  async (t) => {
    const db = await postgres(t);
    const { url, query, admin } = db;
    const {
      root,
      disk,
      continuity,
      config,
      env,
      history,
      namespace,
      enroll,
      paired,
      api,
      serve,
      credentials,
      devices,
    } = await deployment(t, db);
    const check = (settings, refusal) => run(settings, [entry, "check-accounts"], refusal);
    for (const name of ["current_accounts", "unrelated"]) {
      await admin("create database " + name);
      const unpaired = { ...env, POSTGRES_URL: url(name) };
      run(unpaired, [migrate]);
      assert.equal(check(unpaired), "present");
    }

    const wrong = { ...paired, POSTGRES_URL: url("unrelated") };
    const mismatch = /account store/i;
    assert.equal(check(wrong, mismatch), "mismatch");
    await enroll("unrelated", randomUUID());
    assert.equal(check(wrong, mismatch), "mismatch");
    await admin("create database untouched");
    run({ ...paired, POSTGRES_URL: url("untouched") }, [migrate], mismatch);
    assert.equal(check({ ...env, POSTGRES_URL: url("untouched") }), "missing");
    const database = join(disk, "data", "sync-relay.sqlite");
    const before = readFileSync(database);
    for (const file of [migrate, accounts, relay]) run(wrong, [file], mismatch);
    assert.deepEqual(readFileSync(database), before);
    await enroll("current_accounts", namespace);
    assert.equal(check(env, mismatch), "mismatch");
    run(env, [migrate], mismatch);
    await query("current_accounts", "create schema shadow");
    const pool = new pg.Pool({
      connectionString: paired.POSTGRES_URL,
      onConnect: accountStoreGuard(namespace, (message) => {
        throw new Error(message);
      }),
    });
    try {
      (await pool.connect()).release(true);
      await admin("alter database current_accounts set search_path to shadow,public");
      assert.equal(check(paired, mismatch), "mismatch");
      await assert.rejects(pool.query("select 1"), mismatch);
      await admin("alter database current_accounts reset search_path");
    } finally {
      await pool.end();
    }
    assert.equal(check(paired), "paired");
    run(paired, [migrate]);
    const wrongConfig = join(root, "other", "deployment.json");
    const other = join(root, "other", "data", "sync-relay.sqlite");
    run(env, [
      "services/sync-relay/dist/relay-deployment.js",
      "initialize",
      "--config",
      wrongConfig,
      "--database",
      other,
      "--continuity-directory",
      join(root, "other", "history"),
    ]);
    const otherBefore = readFileSync(other);
    run({ ...paired, DOHC_RELAY_DEPLOYMENT_CONFIG: wrongConfig }, [relay], mismatch);
    assert.deepEqual(readFileSync(other), otherBefore);
    const { owner, removed } = await devices();
    // With all processes stopped, keep the same account store from just before the revoke.
    await admin("create database earlier template current_accounts");
    const bytes = "Fictional packing list";
    const blob = "/sync/proof/blobs/" + createHash("sha256").update(bytes).digest("hex");
    const sessions = "/sync/account/sessions";
    await serve(async (host) => {
      await request(host + sessions, removed.headers);
      // Rolling updates run preflight while the previous relay still owns its exclusive lock.
      assert.equal(pairedRelayMatches(config, join(disk, "data"), continuity, namespace), true);
      await request(host + "/sync/workspaces", owner.headers, { workspaceId: "proof" });
      const saved = await fetch(host + blob, {
        method: "PUT",
        body: bytes,
        headers: owner.headers,
        signal: AbortSignal.timeout(15000),
      });
      assert.equal(saved.status, 200);
      await request(host + sessions + "/" + removed.session + "/revoke", owner.headers, {});
      await request(host + sessions, removed.headers, undefined, 401);
    });
    // No service may start against the stale clone. A matching identity cannot detect this rollback.
    const present = async (name) =>
      (await query(name, 'select id from public."session" where id=$1', [removed.session])).length;
    assert.equal(check({ ...paired, POSTGRES_URL: url("earlier") }), "paired");
    assert.equal(await present("earlier"), 1);
    assert.equal(await present("current_accounts"), 0);
    t.diagnostic(
      "Same identity, different currency. Only the older copy contains the removed session.",
    );
    const reopen = async (label) => {
      const fresh = await api((host) => signIn(host, credentials));
      assert.equal(fresh.user, owner.user);
      await serve(async (host) => {
        await request(host + sessions, removed.headers, undefined, 401);
        await request(host + blob, removed.headers, undefined, 401);
        for (const device of [owner, fresh]) {
          await request(host + sessions, device.headers);
          assert.equal(await (await request(host + blob, device.headers)).text(), bytes);
        }
      });
      t.diagnostic(label + ": original and new devices read the file, revoked device refused.");
    };
    await reopen("Retained disk restart");
    for (const folder of [history, continuity]) {
      renameSync(folder, folder + "-withheld");
      run(paired, [relay], /ENOENT/);
      assert.equal(existsSync(folder), false);
      mkdirSync(folder);
      run(paired, [relay], /ENOENT/);
      assert.deepEqual(readdirSync(folder), []);
      rmdirSync(folder);
      renameSync(folder + "-withheld", folder);
    }
    // Replacement bytes were copied cold. This does not exercise replication or independent disks.
    const copy = join(root, "copy");
    cpSync(disk, copy, { recursive: true, errorOnExist: true, force: false });
    renameSync(disk, join(root, "original-withheld"));
    renameSync(copy, disk);
    await reopen("Isolated cold replacement");
  },
);

test(
  "a confirmed account change survives a database crash when the database's own default would lose it",
  {
    skip: process.env.DOHC_RECOVERY_DRILL !== "1",
    timeout: 300000,
  },
  async (t) => {
    const db = await postgres(t);
    const { env, paired, enroll, namespace, api, serve, credentials, devices } = await deployment(
      t,
      db,
    );
    const { admin, query, url } = db;
    const name = "current_accounts";
    const crash = async () => {
      await db.crash();
      env.POSTGRES_URL = url(name);
      paired.POSTGRES_URL = url(name);
    };
    const show = async (setting, database = "postgres") =>
      (await query(database, "select current_setting($1) as value", [setting]))[0].value;
    const configure = async (setting, value) => {
      await admin("alter system set " + setting + " = '" + value + "'");
      await admin("select pg_reload_conf()");
      await until(setting + " to be " + value, async () => (await show(setting)) === value);
    };
    // Postgres stores a commit confirmed early within three of these delays. Lengthen them, so a
    // crash right after the answer would lose it.
    await configure("wal_writer_delay", "10s");
    await configure("synchronous_commit", "off");
    await admin("create database " + name);
    await admin("alter database " + name + " set synchronous_commit = off");
    assert.equal(await show("synchronous_commit", name), "off");

    // One session can't read another's settings. These triggers record the value inside the very
    // transactions that migrate the database and end a session.
    await query(
      name,
      `create schema drill;
      create table drill.used (change text, mode text);
      create function drill.migrated() returns event_trigger language plpgsql as $$
        begin insert into drill.used values ('migration', current_setting('synchronous_commit')); end $$;
      create function drill.ended() returns trigger language plpgsql as $$
        begin insert into drill.used values (old.id, current_setting('synchronous_commit')); return null; end $$;
      create event trigger migrated on ddl_command_end execute function drill.migrated()`,
    );
    const used = async (change) =>
      (await query(name, "select distinct mode from drill.used where change = $1", [change])).map(
        (found) => found.mode,
      );
    const files = readdirSync("packages/workspace-postgres/src/db/migrations").filter((file) =>
      file.endsWith(".sql"),
    );
    run(env, [migrate]);
    await crash();
    assert.equal((await query(name, "select id from dohc_migrations")).length, files.length);
    assert.deepEqual(await used("migration"), ["local"]);
    t.diagnostic(
      "Migrations committed with local and all " + files.length + " survived the crash.",
    );
    await query(name, "drop event trigger migrated");
    await query(
      name,
      'create trigger ended after delete on "session" for each row execute function drill.ended()',
    );
    await enroll(name, namespace);
    assert.equal(run(paired, [entry, "check-accounts"]), "paired");

    const { owner, removed } = await devices();
    const leaving = await api((host) => signIn(host, credentials));
    const present = async ({ session }) =>
      (await query(name, 'select 1 from "session" where id = $1', [session])).length;
    const sessions = "/sync/account/sessions";
    // One service's stored commit also stores every earlier one, so crash after each answer.
    await serve(async (host) => {
      await request(host + sessions + "/" + removed.session + "/revoke", owner.headers, {});
      await crash();
    });
    assert.equal(await present(removed), 0);
    assert.deepEqual(await used(removed.session), ["local"]);
    t.diagnostic("sync-relay ended a session with local. It stayed ended after the crash.");
    await api(async (host) => {
      await request(host + "/api/auth/sign-out", leaving.headers, {});
      await crash();
    });
    assert.equal(await present(leaving), 0);
    assert.deepEqual(await used(leaving.session), ["local"]);
    t.diagnostic("workspace-api signed a device out with local. It stayed out after the crash.");
    await serve(async (host) => {
      for (const ended of [removed, leaving])
        await request(host + sessions, ended.headers, undefined, 401);
      await request(host + sessions, owner.headers);
    });

    // The same change on a connection dohc did not prepare must be lost. Postgres can still store
    // it early by chance, so try a few times.
    let control;
    for (let attempt = 1; ; attempt++) {
      control = await api((host) => signIn(host, credentials));
      // A reload wakes the background writer, which then waits its full delay again.
      await admin("select pg_reload_conf()");
      await delay(500);
      const ended = await query(name, 'delete from "session" where id = $1 returning id', [
        control.session,
      ]);
      assert.equal(ended.length, 1);
      await crash();
      if (await present(control)) {
        t.diagnostic("Control: the same change with off was lost on attempt " + attempt + ".");
        break;
      }
      assert.ok(attempt < 3, "the control change must be lost");
    }

    const pool = new pg.Pool({
      connectionString: url(name),
      max: 1,
      idleTimeoutMillis: 0,
      query_timeout: 5000,
      onConnect: accountStoreGuard(namespace, (message) => {
        throw new Error(message);
      }),
    });
    pool.on("error", () => undefined);
    const held = async () =>
      (
        await pool.query(
          "select pg_backend_pid() as pid, current_setting('synchronous_commit') as mode",
        )
      ).rows[0];
    try {
      // Raising off must not make an account change wait for a standby that isn't there.
      await configure("synchronous_standby_names", "absent");
      await pool.query('delete from "session" where id = $1', [control.session]);
      await configure("synchronous_standby_names", "");
      await admin("alter database " + name + " reset synchronous_commit");
      await configure("synchronous_commit", "on");
      (await pool.connect()).release(true);

      const before = await held();
      assert.equal(before.mode, "on");
      await configure("synchronous_commit", "off");
      assert.deepEqual(await held(), before);

      (await pool.connect()).release(true);
      await configure("fsync", "off");
      await assert.rejects(pool.query('delete from "session"'), /fsync/);
      assert.equal(await present(owner), 1);
    } finally {
      await pool.end();
    }
    const unsafe = /fsync off/;
    assert.equal(run(paired, [entry, "check-accounts"], unsafe), "unsafe");
    for (const file of [migrate, accounts, relay]) run(paired, [file], unsafe);
  },
);

async function synchronousAccounts(t) {
  const db = await postgres(t);
  const fixture = await deployment(t, db);
  await db.admin("create database current_accounts");
  run(fixture.env, [migrate]);
  await fixture.enroll("current_accounts", fixture.namespace);
  const { owner, removed } = await fixture.devices();
  const copy = await replicate(db);
  const sessions = "/sync/account/sessions";
  const revoke = (host) =>
    fetch(host + sessions + "/" + removed.session + "/revoke", {
      method: "POST",
      headers: owner.headers,
      signal: AbortSignal.timeout(30000),
    });
  const waiting = async (pattern) =>
    until("account transaction waiting for standby replay", async () => {
      const rows = await db.query(
        "postgres",
        "select pid from pg_stat_activity where datname='current_accounts' and wait_event='SyncRep' and query ilike $1",
        [pattern],
      );
      assert.ok(rows.length <= 1);
      return rows[0]?.pid;
    });
  return { ...fixture, db, owner, removed, copy, revoke, waiting, sessions };
}

test(
  "a confirmed account session removal reaches the independent Postgres process before primary loss",
  {
    skip: process.env.DOHC_RECOVERY_STANDBY !== "1",
    timeout: 300000,
  },
  async (t) => {
    const { api, serve, credentials, owner, removed, copy, revoke, waiting, sessions, namespace } =
      await synchronousAccounts(t);
    const retained = await api((host) => signIn(host, credentials));
    assert.equal(retained.user, owner.user);
    await serve(async (host) => {
      await request(host + sessions, removed.headers);
      await request(host + sessions, retained.headers);
      await copy.pause();
      const before = await copy.position();
      let answered = false;
      const pending = revoke(host)
        .then(
          (response) => response.status,
          () => null,
        )
        .finally(() => {
          answered = true;
        });
      const deletion = 'delete from "session"%';
      const backend = await waiting(deletion);
      const paused = copy.evidence(retained, removed);
      assert.equal(paused.ended_device_present, true);
      assert.equal(paused.retained, true);
      // The Docker read blocks Node. Give queued HTTP replies a chance to settle
      // while an independent database round trip confirms the same backend is waiting.
      assert.equal(await waiting(deletion), backend);
      assert.equal(answered, false);
      copy.resume();
      assert.equal(await pending, 200);
      const witness = { ...(await copy.position()), namespace };
      copy.losePrimary();
      const survivor = copy.evidence(retained, removed);
      assert.notEqual(before.lsn, witness.lsn);
      assert.equal(current(paused, witness), false);
      assert.equal(current(survivor, witness), true);
      assert.equal(current({ ...survivor, lsn: paused.lsn }, witness), false);
      assert.equal(current({ ...survivor, timeline: witness.timeline + 1 }, witness), false);
      assert.equal(current({ ...survivor, system_id: "wrong" }, witness), false);
      assert.equal(current({ ...survivor, namespace: randomUUID() }, witness), false);
      t.diagnostic(
        "Paused at " +
          paused.lsn +
          ", HTTP confirmation witnessed at " +
          witness.lsn +
          ", read-only survivor at " +
          survivor.lsn +
          ". No promotion.",
      );
    });
  },
);

test(
  "negative control: the same account identity on an isolated replica cannot clear recovery after a local-only acknowledgement",
  {
    skip: process.env.DOHC_RECOVERY_STANDBY !== "1",
    timeout: 300000,
  },
  async (t) => {
    const { db, serve, owner, removed, copy, revoke, namespace } = await synchronousAccounts(t);
    await db.admin("alter database current_accounts set synchronous_commit = local");
    assert.equal(
      (await db.query("current_accounts", "show synchronous_commit"))[0].synchronous_commit,
      "local",
    );
    await serve(async (host) => {
      await copy.detach();
      assert.equal((await revoke(host)).status, 200);
      assert.deepEqual(
        await db.query("current_accounts", 'select 1 from "session" where id=$1', [
          removed.session,
        ]),
        [],
      );
      const witness = { ...(await copy.position()), namespace };
      copy.losePrimary();
      const survivor = copy.evidence(owner, removed);
      assert.equal(survivor.namespace, witness.namespace);
      assert.equal(survivor.system_id, witness.system_id);
      assert.equal(survivor.timeline, witness.timeline);
      assert.equal(survivor.read_only, true);
      assert.equal(survivor.retained, true);
      assert.equal(survivor.ended_device_present, true);
      assert.equal(current(survivor, witness), false);
      assert.equal(current({ ...survivor, ended_device_present: false }, witness), false);
      t.diagnostic(
        "Unsafe control returned 200 at " +
          witness.lsn +
          ". Survivor at " +
          survivor.lsn +
          " still contains the ended session. Recovery refused by the drill.",
      );
    });
  },
);

test(
  "an account change whose replication wait was interrupted is never reported as done",
  {
    skip: process.env.DOHC_RECOVERY_STANDBY !== "1",
    timeout: 300000,
  },
  async (t) => {
    const { db, api, serve, credentials, owner, removed, copy, revoke, waiting } =
      await synchronousAccounts(t);
    const leaving = await api((host) => signIn(host, credentials));
    // The services must receive the warning even where the database hides warnings.
    await db.admin("alter database current_accounts set client_min_messages = error");
    const interrupt = async (send, pattern) => {
      const start = Date.now();
      const answer = send().then((response) => {
        // The account pool gives up on a statement after five seconds, which is not this refusal.
        assert.ok(Date.now() - start < 5000, "the answer came from a statement timeout");
        return response;
      });
      const [response] = await Promise.all([
        answer,
        waiting(pattern).then((backend) =>
          db.query("postgres", "select pg_cancel_backend($1)", [backend]),
        ),
      ]);
      return response;
    };
    const post = (url, headers, data) =>
      fetch(url, {
        method: "POST",
        headers: { origin: new URL(url).origin, "content-type": "application/json", ...headers },
        body: JSON.stringify(data),
        signal: AbortSignal.timeout(30000),
      });
    await copy.detach();
    await serve(async (host) => {
      const revoked = await interrupt(() => revoke(host), 'delete from "session"%');
      assert.equal(revoked.status, 500);
    });
    await api(async (host) => {
      const auth = host + "/api/auth";
      const signedOut = await interrupt(
        () => post(auth + "/sign-out", leaving.headers, {}),
        'delete from "session"%',
      );
      assert.equal(signedOut.status, 503);
      const signedIn = await interrupt(
        () => post(auth + "/sign-in/email", {}, credentials),
        '%into "session"%',
      );
      assert.ok(signedIn.status >= 500, "sign-in answered " + signedIn.status);
      assert.equal(signedIn.headers.get("set-cookie"), null);
    });
    // Each refusal is an unknown outcome: this database made the change and the copy did not.
    const ended = [removed.session, leaving.session];
    assert.deepEqual(
      await db.query("current_accounts", 'select 1 from "session" where id = any($1)', [ended]),
      [],
    );
    copy.losePrimary();
    for (const device of [removed, leaving])
      assert.equal(copy.evidence(owner, device).ended_device_present, true);
  },
);
