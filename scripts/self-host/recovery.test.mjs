import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initialSettings } from "../../tools/self-host/bootstrap.mjs";
import { apnsKeyTarget, caddyRoutesTarget } from "../../tools/self-host/config.mjs";
import { archiveDeployment } from "./archive.mjs";
import { parseRecoveryArguments, recoveryComposeArgs, runRecovery } from "./recovery.mjs";

const config = {
  name: "recovery-test",
  services: {
    "sync-relay": {
      image: "image",
      environment: { DOHC_RELAY_DEPLOYMENT_CONFIG: "/continuity/deployment.json" },
    },
  },
  volumes: { data: { name: "recovery_data" } },
};

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "dohc-recovery-wrapper-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const bound = (device, o = "bind") => ({ Driver: "local", Options: { type: "none", o, device } });
function runner({
  failMaintenance = false,
  foreign = false,
  missingVolume = false,
  mounts = [{ Type: "volume", Name: "recovery_data", RW: true }],
  volumes = {},
  served = config,
  running = "sync-relay\nshare-web\n",
} = {}) {
  const calls = [];
  const known = { recovery_data: bound("/mnt/disk/dohc/sync-relay"), ...volumes };
  return {
    calls,
    run(args) {
      calls.push(args);
      if (args.includes("config")) return JSON.stringify(served);
      if (args[0] === "volume" && args[1] === "inspect") {
        if (missingVolume) throw new Error("missing deployment volume");
        return JSON.stringify(
          args.slice(2).map((name) => {
            if (!known[name]) throw new Error("no such volume");
            return { Name: name, ...known[name] };
          }),
        );
      }
      if (args[0] === "ps") return foreign ? "foreign-container\n" : "";
      if (args[0] === "inspect")
        return JSON.stringify([
          {
            Name: "/portainer_agent",
            Mounts: mounts,
            Config: { Labels: { "com.docker.compose.project": "other" } },
          },
        ]);
      if (args.includes("ps")) return running;
      if (args.includes("run") && failMaintenance) throw new Error("refused");
      return "done";
    },
  };
}

test("backup stops before maintenance and resumes only previously running services", async (t) => {
  const root = await fixture(t),
    mock = runner();
  await runRecovery(
    parseRecoveryArguments(["backup", join(root, "snapshot")]),
    mock.run,
    () => {},
    ["compose"],
  );
  assert.ok(
    mock.calls.findIndex((args) => args.includes("stop")) <
      mock.calls.findIndex((args) => args.includes("run")),
  );
  assert.ok(
    mock.calls.findIndex((args) => args[0] === "volume" && args[1] === "inspect") <
      mock.calls.findIndex((args) => args.includes("stop")),
  );
  assert.deepEqual(mock.calls.at(-1), ["compose", "start", "sync-relay", "share-web"]);
});

test("missing deployment volumes refuse every maintenance operation before stop", async (t) => {
  const root = await fixture(t);
  for (const action of ["backup", "check-backup", "restore", "archive"]) {
    const directory = join(root, action);
    if (["check-backup", "restore"].includes(action)) await mkdir(directory);
    const mock = runner({ missingVolume: true });
    await assert.rejects(
      runRecovery(parseRecoveryArguments([action, directory]), mock.run, () => {}, ["compose"]),
      /missing deployment volume/,
    );
    assert.equal(
      mock.calls.some(
        (args) => args.includes("stop") || args.includes("run") || args.includes("start"),
      ),
      false,
    );
  }
});

test("archive failure after stop never restarts services", async (t) => {
  const root = await fixture(t),
    mock = runner();
  const options = parseRecoveryArguments([
    "archive",
    join(root, "archive"),
    "--env-path",
    join(root, "missing.env"),
  ]);
  await assert.rejects(
    runRecovery(options, mock.run, () => {}, ["compose"]),
    /ENOENT/,
  );
  assert.equal(
    mock.calls.some((args) => args.includes("stop")),
    true,
  );
  assert.equal(
    mock.calls.some((args) => args.includes("start")),
    false,
  );
});

test("snapshot runs online and never stops, restarts or deletes anything", async (t) => {
  const root = await fixture(t),
    mock = runner(),
    envFile = join(root, "env");
  await writeFile(envFile, "DOHC_SNAPSHOT_KEY=key-from-env\n");
  await runRecovery(
    parseRecoveryArguments(["snapshot", join(root, "offsite"), "--env-path", envFile]),
    mock.run,
    () => {},
    ["compose"],
  );
  assert.equal(
    mock.calls.some(
      (args) =>
        args.includes("stop") ||
        args.includes("start") ||
        args.includes("rm") ||
        args.includes("down"),
    ),
    false,
  );
  const run = mock.calls.find((args) => args.includes("run"));
  assert.deepEqual(run.slice(run.indexOf("relay-snapshot")), [
    "relay-snapshot",
    "snapshot",
    "--database",
    "/data/sync-relay.sqlite",
    "--state-directory",
    "/snapshots",
    "--directory",
    "/backup/offsite",
  ]);
  assert.ok(run.includes(`${root}:/backup`));
  const inspected = mock.calls.find((args) => args[0] === "volume" && args[1] === "inspect");
  assert.deepEqual(inspected, ["volume", "inspect", "recovery_data"]);
});

test("verify mounts no deployment volume and passes only the snapshot key", async (t) => {
  const root = await fixture(t),
    envFile = join(root, "env");
  await writeFile(envFile, "DOHC_SNAPSHOT_KEY=key-from-env\nPOSTGRES_PASSWORD=not-passed\n");
  const snapshot = join(root, "taken.dohc-snapshot");
  await writeFile(snapshot, "sealed");
  const calls = [];
  const run = (args, env) => {
    calls.push({ args, env });
    return args.includes("config") ? JSON.stringify(config) : "verified";
  };
  await runRecovery(
    parseRecoveryArguments([
      "verify",
      join(root, "checked"),
      "--snapshot",
      snapshot,
      "--env-path",
      envFile,
    ]),
    run,
    () => {},
    ["compose"],
  );
  const verify = calls.at(-1);
  assert.deepEqual(verify.env, { DOHC_SNAPSHOT_KEY: "key-from-env" });
  assert.equal(verify.args.filter((value) => value.startsWith("type=volume")).length, 0);
  assert.deepEqual(
    verify.args.slice(verify.args.indexOf("--network"), verify.args.indexOf("--network") + 2),
    ["--network", "none"],
  );
  assert.ok(verify.args.includes(`type=bind,source=${root},target=/source,readonly`));
  assert.equal(
    calls.some(({ args }) => args.includes("stop") || args[0] === "volume"),
    false,
  );
  await mkdir(join(root, "existing"));
  await assert.rejects(
    runRecovery(
      parseRecoveryArguments([
        "verify",
        join(root, "existing"),
        "--snapshot",
        snapshot,
        "--env-path",
        envFile,
      ]),
      run,
      () => {},
      ["compose"],
    ),
    /new directory/,
  );
  assert.throws(() => parseRecoveryArguments(["verify", join(root, "checked")]));
  assert.throws(() => parseRecoveryArguments(["backup", join(root, "b"), "--snapshot", snapshot]));
});

test("usage reads the relay volume read-only, offline, with no secrets and no directory", async (t) => {
  const root = await fixture(t),
    envFile = join(root, "env");
  await writeFile(envFile, "DOHC_SNAPSHOT_KEY=not-passed\nPOSTGRES_PASSWORD=not-passed\n");
  const served = {
    ...config,
    volumes: { dohc_self_host_sync_relay: { name: "recovery_relay" }, ...config.volumes },
  };
  const calls = [];
  let volumeMissing = false;
  const run = (args, env) => {
    calls.push({ args, env });
    if (args[0] === "volume" && volumeMissing) throw new Error("no such volume");
    return args.includes("config") ? JSON.stringify(served) : "report";
  };
  const logged = [];
  await runRecovery(
    parseRecoveryArguments(["usage", "--top", "5", "--env-path", envFile]),
    run,
    (line) => logged.push(line),
    ["compose"],
  );
  assert.deepEqual(logged, ["report"]);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[1].args, ["volume", "inspect", "recovery_relay"]);
  const usage = calls.at(-1);
  assert.equal(usage.env, undefined);
  assert.deepEqual(usage.args.slice(0, 11), [
    "run",
    "--rm",
    "--network",
    "none",
    "--read-only",
    "--tmpfs",
    "/tmp",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges:true",
  ]);
  assert.deepEqual(usage.args.slice(11), [
    "--mount",
    "type=volume,source=recovery_relay,target=/data,readonly",
    "--entrypoint",
    "node",
    "image",
    "/app/services/sync-relay/dist/relay-snapshot.js",
    "usage",
    "--database",
    "/data/sync-relay.sqlite",
    "--top",
    "5",
  ]);
  await runRecovery(parseRecoveryArguments(["usage", "--env-path", envFile]), run, () => {}, [
    "compose",
  ]);
  assert.ok(!calls.at(-1).args.includes("--top"));
  assert.throws(() => parseRecoveryArguments(["usage", join(root, "out")]));
  assert.throws(() => parseRecoveryArguments(["usage", "--top", "0"]));
  assert.throws(() => parseRecoveryArguments(["snapshot", join(root, "out"), "--top", "5"]));
  // A missing volume is refused before docker run could create an empty one.
  volumeMissing = true;
  const before = calls.length;
  await assert.rejects(
    runRecovery(parseRecoveryArguments(["usage", "--env-path", envFile]), run, () => {}, [
      "compose",
    ]),
    /no such volume/,
  );
  assert.ok(!calls.slice(before).some(({ args }) => args[0] === "run"));
  volumeMissing = false;
  delete served.volumes.dohc_self_host_sync_relay;
  await assert.rejects(
    runRecovery(parseRecoveryArguments(["usage", "--env-path", envFile]), run, () => {}, [
      "compose",
    ]),
    /no relay volume/,
  );
});

test("snapshot and verify refuse to run without a snapshot key", async (t) => {
  const root = await fixture(t),
    envFile = join(root, "env"),
    snapshot = join(root, "taken.dohc-snapshot");
  await writeFile(envFile, "DOHC_SNAPSHOT_KEY=\n");
  await writeFile(snapshot, "sealed");
  for (const args of [
    ["snapshot", join(root, "offsite")],
    ["verify", join(root, "checked"), "--snapshot", snapshot],
  ]) {
    const mock = runner();
    await assert.rejects(
      runRecovery(parseRecoveryArguments([...args, "--env-path", envFile]), mock.run, () => {}, [
        "compose",
      ]),
      /Set DOHC_SNAPSHOT_KEY in .* to the snapshot key/,
    );
    assert.deepEqual(mock.calls, []);
  }
});

test("a foreign volume writer is refused before stop and named with its mount", async (t) => {
  const root = await fixture(t),
    mock = runner({ foreign: true });
  await assert.rejects(
    runRecovery(parseRecoveryArguments(["backup", join(root, "snapshot")]), mock.run, () => {}, [
      "compose",
    ]),
    {
      message:
        "Running containers outside recovery-test can write its storage. Stop them before recovery: portainer_agent (recovery_data).",
    },
  );
  assert.equal(
    mock.calls.some((args) => args.includes("stop")),
    false,
  );
});

test("an archive keeps bound configuration files but leaves out the APNs auth key", async (t) => {
  const root = await fixture(t);
  const ca = join(root, "postgres-ca.pem"),
    key = join(root, "AuthKey_KEY1234567.p8"),
    envFile = join(root, ".env.self-host");
  await writeFile(ca, "provider CA");
  await writeFile(key, "apple signing key");
  await writeFile(envFile, `DOHC_RELAY_APNS_KEY_FILE=${key}\n`);
  const bind = (source, target) => ({ type: "bind", source, target, read_only: true });
  const archived = {
    name: "archive-test",
    services: {
      "sync-relay": {
        image: "image",
        volumes: [bind(ca, "/etc/dohc/postgres-ca.pem"), bind(key, apnsKeyTarget)],
      },
      "workspace-api": {
        image: "image",
        volumes: [bind(ca, "/etc/dohc/postgres-ca.pem"), bind(key, "/run/override/apns.p8")],
      },
    },
    volumes: {},
  };
  const directory = join(root, "archive");
  await archiveDeployment({ directory, envFile }, archived, () => "[]");
  const manifest = JSON.parse(await readFile(join(directory, "archive.json"), "utf8"));
  assert.deepEqual(
    manifest.files.filter((file) => file.source).map((file) => file.source),
    [ca],
  );
  for (const name of await readdir(directory))
    assert.ok(!(await readFile(join(directory, name), "utf8")).includes("apple signing key"), name);
  assert.ok(
    manifest.limitations.includes(
      `Leaves out the APNs auth key ${key}. Keep your own copy: Apple lets you download it only once.`,
    ),
  );
});

test("an archive refuses an APNs auth key inside the deployment's storage before it stops anything", async (t) => {
  const root = await fixture(t),
    key = "/mnt/disk/dohc/sync-relay/apns-key.p8";
  const mock = runner({
    served: {
      ...config,
      services: {
        "sync-relay": {
          ...config.services["sync-relay"],
          volumes: [{ type: "bind", source: key, target: apnsKeyTarget, read_only: true }],
        },
      },
    },
  });
  await assert.rejects(
    runRecovery(parseRecoveryArguments(["archive", join(root, "archive")]), mock.run, () => {}, [
      "compose",
    ]),
    new RegExp(`The APNs auth key ${key} is inside the deployment's storage`),
  );
  assert.equal(
    mock.calls.some((args) => args.includes("stop")),
    false,
  );
});

test("an archive skips the extra Caddy routes directory with a limitation note and rejects other bind directories before stop", async (t) => {
  const root = await fixture(t);
  const routesDir = join(root, "routes.d");
  const otherDir = join(root, "other-dir");
  const envFile = join(root, ".env.self-host");
  await mkdir(routesDir);
  await mkdir(otherDir);
  await writeFile(join(routesDir, "billing.caddy"), "handle /billing/* {}\n");
  await writeFile(envFile, `DOHC_CADDY_ROUTES_DIR=${routesDir}\n`);

  const archived = {
    name: "archive-routes",
    services: {
      gateway: {
        image: "caddy",
        volumes: [{ type: "bind", source: routesDir, target: caddyRoutesTarget, read_only: true }],
      },
    },
    volumes: {},
  };
  const directory = join(root, "archive-ok");
  await archiveDeployment({ directory, envFile }, archived, () => "[]");
  const manifest = JSON.parse(await readFile(join(directory, "archive.json"), "utf8"));
  assert.ok(
    manifest.limitations.includes(
      `Leaves out the extra Caddy routes folder ${routesDir}. Keep your own copy of those route files.`,
    ),
  );

  const mock = runner({
    served: {
      ...config,
      services: {
        ...config.services,
        gateway: {
          image: "caddy",
          volumes: [{ type: "bind", source: otherDir, target: "/etc/custom-dir", read_only: true }],
        },
      },
    },
  });
  await assert.rejects(
    runRecovery(
      parseRecoveryArguments(["archive", join(root, "archive-fail"), "--env-path", envFile]),
      mock.run,
      () => {},
      ["compose"],
    ),
    /a bound directory needs separate backup/,
  );
  assert.equal(
    mock.calls.some((args) => args.includes("stop")),
    false,
  );
});

test("recovery verify strips missing operator extra compose and Caddy routes settings", async (t) => {
  const root = await fixture(t);
  const envFile = join(root, ".env.self-host");
  const base = {
    ...initialSettings({ origin: "https://drive.team.invalid", image: "dohc-self-host:test" }),
    DOHC_SMTP_HOST: "mail.team.invalid",
    DOHC_SMTP_PORT: "587",
    DOHC_SMTP_SECURE: "false",
    DOHC_SMTP_FROM: "dohc@team.invalid",
    DOHC_EXTRA_COMPOSE_FILE: "/missing/compose.extra.yml",
    DOHC_CADDY_ROUTES_DIR: "/missing/routes.d",
  };
  await writeFile(
    envFile,
    Object.entries(base)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n") + "\n",
  );
  const args = recoveryComposeArgs({
    action: "verify",
    envFile,
    composeFiles: [],
  });
  assert.equal(args.includes("/missing/compose.extra.yml"), false);
  assert.equal(args.includes("tools/self-host/compose.caddy-routes.yml"), false);
});
