import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import test from "node:test";
import { defineMappingTag, defineScalarTag, defineSequenceTag, load, YAML11_SCHEMA } from "js-yaml";
import {
  addSessionSealKey,
  initialSettings,
  privateRouteInstructions,
} from "../tools/self-host/bootstrap.mjs";
import {
  completedComposeServices,
  deploymentChecks,
  extraComposeServices,
  gatewayConfigFiles,
  gatewayConfigHash,
  rollingUpdateSteps,
  startupWaitSeconds,
  validateSettings,
  composeArgs,
  dataDiskVolumeErrors,
  relayDeploymentCheck,
  relayDeploymentError,
} from "../tools/self-host/config.mjs";
import { postgresUrl, relayInitializationRequired } from "../tools/self-host/entrypoint.mjs";

const composeText = readFileSync("docker-compose.self-host.yml", "utf8");
const compose = load(composeText, { schema: YAML11_SCHEMA });
const settings = () => ({
  ...parseEnv(readFileSync(".env.self-host.example", "utf8")),
  ...initialSettings({ origin: "https://dohc.team.invalid", image: "dohc-self-host:v1" }),
  DOHC_SMTP_HOST: "mail.team.invalid",
  DOHC_SMTP_FROM: "dohc@team.invalid",
});

test("production services use built images without source mounts or install commands", () => {
  for (const name of ["workspace-api", "sync-relay", "share-web"]) {
    const service = compose.services[name];
    assert.match(service.image, /^\$\{DOHC_IMAGE:\?/);
    assert.deepEqual(service.command, [name]);
    assert.equal(service.environment.NODE_ENV, "production");
    assert.equal(service.restart, "unless-stopped");
    assert.ok(service.healthcheck.test);
    assert.ok(!(service.volumes ?? []).some((value) => value.startsWith(".:")));
    assert.equal(service.ports, undefined);
  }
});

test("auth, relay, and share links advertise the same public origin and exchange key, and the relay accepts live editing from share links", () => {
  const api = compose.services["workspace-api"].environment,
    relay = compose.services["sync-relay"].environment;
  const viewer = compose.services["share-web"].environment;
  assert.equal(api.WORKSPACE_API_BASE_URL, api.DOHC_SERVER_RELAY_URL);
  assert.equal(api.WORKSPACE_API_BASE_URL, viewer.DOHC_SHARE_WEB_PUBLIC_ORIGIN);
  assert.equal(api.WORKSPACE_API_BASE_URL, relay.SYNC_RELAY_AUTH_BASE_URL);
  assert.equal(relay.DOHC_RELAY_EXCHANGE_KEY, viewer.DOHC_SHARE_WEB_RELAY_EXCHANGE_KEY);
  const liveHosts = relay.DOHC_RELAY_NAMED_LIVE_HOSTS.split(",");
  assert.ok(
    liveHosts.includes(new URL(viewer.DOHC_SHARE_WEB_RELAY_URL).host),
    "the relay must accept live editing that share links forward to it",
  );
  assert.ok(
    liveHosts.includes(viewer.DOHC_SHARE_WEB_PUBLIC_HOSTS),
    "the relay must still accept live editing through the public address",
  );
  assert.equal(
    api.DOHC_AUTH_TRUSTED_PROXIES,
    `${compose.services.gateway.networks.dohc.ipv4_address},${compose.services["share-web"].networks.dohc.ipv4_address}`,
  );
});

test("fresh configuration generates independent secrets and refuses invalid private endpoints", () => {
  const first = initialSettings({ origin: "https://machine.tail.ts.net", mode: "private" });
  const second = initialSettings({ origin: "https://machine.tail.ts.net", mode: "private" });
  assert.notEqual(first.BETTER_AUTH_SECRET, second.BETTER_AUTH_SECRET);
  assert.notEqual(first.BETTER_AUTH_SECRET, first.DOHC_RELAY_LINK_KEY);
  assert.equal(first.BETTER_AUTH_SECRET.length, 43);
  assert.throws(() => initialSettings({ origin: "http://machine.tail.ts.net", mode: "private" }));
  assert.throws(() => initialSettings({ origin: "https://public.invalid", mode: "private" }));
  assert.match(
    privateRouteInstructions(first).join("\n"),
    /Confirm HTTPS port 443 has no existing route/,
  );
});

test("share links get their own generated seal key, which an upgrade adds to an older configuration", () => {
  assert.equal(
    compose.services["share-web"].environment.DOHC_SHARE_WEB_SESSION_SEAL_KEY,
    "${DOHC_SHARE_WEB_SESSION_SEAL_KEY:-}",
  );
  const generated = settings();
  assert.match(generated.DOHC_SHARE_WEB_SESSION_SEAL_KEY, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(generated.DOHC_SHARE_WEB_SESSION_SEAL_KEY, generated.DOHC_RELAY_EXCHANGE_KEY);
  // A configuration from before the key existed stays valid, and the upgrade then adds the key.
  assert.deepEqual(
    validateSettings({ ...generated, DOHC_SHARE_WEB_SESSION_SEAL_KEY: undefined }),
    [],
  );
  for (const invalid of [
    "change-me",
    "short",
    generated.DOHC_RELAY_EXCHANGE_KEY,
    generated.DOHC_SNAPSHOT_KEY,
  ])
    assert.ok(
      validateSettings({ ...generated, DOHC_SHARE_WEB_SESSION_SEAL_KEY: invalid }).some((error) =>
        error.includes("DOHC_SHARE_WEB_SESSION_SEAL_KEY"),
      ),
      invalid,
    );

  const key = "k".repeat(43);
  for (const older of [
    "DOHC_IMAGE=old:v1\nBETTER_AUTH_SECRET='preserve-this-value'",
    "DOHC_IMAGE=old:v1\nDOHC_SHARE_WEB_SESSION_SEAL_KEY=\nBETTER_AUTH_SECRET='preserve-this-value'\n",
  ]) {
    const updated = addSessionSealKey(older, key);
    assert.deepEqual(parseEnv(updated), {
      ...parseEnv(older),
      DOHC_SHARE_WEB_SESSION_SEAL_KEY: key,
    });
    assert.equal(updated.match(/DOHC_SHARE_WEB_SESSION_SEAL_KEY/g).length, 1);
    assert.equal(addSessionSealKey(updated), updated);
  }
  // A line of a quoted value that looks like the empty assignment is not replaced.
  for (const quoted of [
    "NOTE='keep\nDOHC_SHARE_WEB_SESSION_SEAL_KEY=\n'\n",
    'DOHC_SMTP_PASSWORD="keep\nDOHC_SHARE_WEB_SESSION_SEAL_KEY="\n',
  ])
    assert.throws(() => addSessionSealKey(quoted, key), /by hand/, quoted);
});

test("diagnostics reject placeholders and invalid origins without revealing secrets", () => {
  assert.deepEqual(validateSettings(settings()), []);
  const invalid = {
    ...settings(),
    DOHC_PUBLIC_ORIGIN: "garbage",
    DOHC_SERVER_NETWORK_ACCESS: "private",
    BETTER_AUTH_SECRET: "change-me",
  };
  assert.ok(validateSettings(invalid).some((error) => error.includes("BETTER_AUTH_SECRET")));
  assert.ok(validateSettings(parseEnv(readFileSync(".env.self-host.example", "utf8"))).length > 0);
});

test("hourly snapshots read the relay read-only, never mount continuity, and start only with off-site storage", () => {
  const service = compose.services["relay-snapshot"];
  assert.deepEqual(service.profiles, ["snapshots"]);
  assert.deepEqual(service.volumes, [
    "dohc_self_host_sync_relay:/data:ro",
    "dohc_self_host_snapshots:/snapshots",
  ]);
  assert.ok(!JSON.stringify(service).includes("continuity"));
  assert.equal(service.read_only, true);
  assert.equal(service.depends_on["sync-relay"].condition, "service_healthy");
  assert.ok(
    !Object.keys(compose.services["sync-relay"].environment).some((name) =>
      name.startsWith("DOHC_SNAPSHOT_"),
    ),
  );
  // Outbound only: its own network, shared with no service, so Postgres, workspace-api and the relay are unreachable.
  assert.deepEqual(service.networks, ["snapshots"]);
  assert.deepEqual(compose.networks.snapshots, {});
  for (const [name, other] of Object.entries(compose.services))
    if (name !== "relay-snapshot")
      assert.ok(!JSON.stringify(other.networks ?? []).includes("snapshots"), name);
  for (const overlay of [
    "private",
    "cloudflare",
    "cloudflare-apps",
    "external-postgres",
    "data-disk",
  ]) {
    const text = readFileSync(`tools/self-host/compose.${overlay}.yml`, "utf8");
    assert.ok(!/relay-snapshot|networks:/.test(text), overlay);
  }
  assert.ok(!composeArgs(".env.self-host", settings(), "up").includes("--profile"));
  const enabled = composeArgs(
    ".env.self-host",
    {
      ...settings(),
      DOHC_SNAPSHOT_S3_BUCKET: "dohc-snapshots",
      DOHC_DATA_DIRECTORY: "/mnt/disk/dohc",
    },
    "up",
  );
  assert.ok(
    enabled.indexOf("tools/self-host/compose.data-disk.yml") < enabled.indexOf("--profile"),
  );
  assert.deepEqual(enabled.slice(enabled.indexOf("--profile"), enabled.indexOf("--profile") + 3), [
    "--profile",
    "snapshots",
    "up",
  ]);
});

// Compose interpolates every service, including those whose profile is off, so a required value here would stop every deployment.

test("existing volumes stored anywhere but the configured disk folder are refused without changing them", () => {
  const device = "/mnt/disk/dohc/continuity",
    options = { type: "none", o: "bind", device };
  const config = {
    volumes: {
      dohc_self_host_postgres: { name: "p_postgres" },
      dohc_self_host_relay_continuity: {
        name: "p_continuity",
        driver: "local",
        driver_opts: options,
      },
    },
  };
  const check = (
    existing,
    missing = {
      status: 1,
      stdout: "",
      stderr: "Error response from daemon: get p_continuity: no such volume",
    },
  ) => {
    const calls = [];
    const errors = dataDiskVolumeErrors(config, (args) => {
      calls.push(args);
      return existing
        ? { status: 0, stdout: JSON.stringify([{ Name: args[2], ...existing }]) }
        : missing;
    });
    assert.deepEqual(calls, [["volume", "inspect", "p_continuity"]]);
    return errors;
  };
  assert.deepEqual(check(undefined), []);
  // Only Docker's own answer establishes that a volume is absent.
  for (const failure of [
    { status: 1, stdout: "", stderr: "Cannot connect to the Docker daemon." },
    { status: null, stdout: "" },
  ]) {
    assert.throws(() => check(undefined, failure), /Docker could not inspect volume p_continuity/);
  }
  assert.deepEqual(check({ Driver: "local", Options: { ...options } }), []);
  assert.match(
    check({ Driver: "local", Options: null }).join(),
    /p_continuity keeps its data in Docker storage, not \/mnt\/disk\/dohc\/continuity\. Restore the previous DOHC_DATA_DIRECTORY/,
  );
  assert.match(
    check({ Driver: "local", Options: { ...options, device: "/mnt/old/dohc/continuity" } }).join(),
    /keeps its data in \/mnt\/old\/dohc\/continuity, not/,
  );
  assert.equal(check({ Driver: "other", Options: { ...options } }).length, 1);
});

function relayCheck(files, unreadable = false) {
  const fs = {
    statSync: (path) => (files.includes(path) ? {} : undefined),
    readdirSync: (folder) => {
      if (unreadable) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      return files.filter((path) => path.startsWith(`${folder}/`));
    },
  };
  const process = { exitCode: 0 },
    output = [];
  try {
    new Function("require", "process", "console", relayDeploymentCheck)(() => fs, process, {
      error() {},
      log: (line) => output.push(line),
    });
  } catch {
    return { status: 1, stdout: "" };
  }
  return { status: process.exitCode, stdout: output.map((line) => `${line}\n`).join("") };
}

test("only the first start of a data-disk deployment may initialize its relay", () => {
  const settings = { DOHC_DATA_DIRECTORY: "/mnt/disk/dohc" };
  const record = "/continuity/deployment.json",
    database = "/data/sync-relay.sqlite",
    hostData = "/host-data/automations/replica.db";
  const snapshotState = "/snapshots/notifications.json";
  const result = (check, firstStart) =>
    relayDeploymentError(
      ".env.self-host",
      settings,
      (args) => {
        assert.ok(
          args.includes("tools/self-host/compose.data-disk.yml") &&
            args.includes("relay-initialize"),
        );
        return check;
      },
      firstStart,
    );
  const found = relayCheck([record, database]),
    empty = relayCheck([]);
  // A later start accepts empty host data: documents rebuild from the relay (claims in progress do not, #2016).
  assert.equal(result(found, false), "");
  assert.equal(result(relayCheck([record, database, hostData]), false), "");
  assert.equal(result(relayCheck([record, database, snapshotState]), false), "");
  assert.equal(result(empty, true), "");
  for (const files of [[], [hostData], [snapshotState], [hostData, snapshotState]]) {
    assert.match(
      result(relayCheck(files), false),
      /No relay deployment found in \/mnt\/disk\/dohc\. Mount the data disk there and try again\. Never recreate its folders/,
    );
  }
  const refusals = [
    [[record, database], "/mnt/disk/dohc/sync-relay, /mnt/disk/dohc/continuity already hold data"],
    [
      [record, database, hostData],
      "/mnt/disk/dohc/sync-relay, /mnt/disk/dohc/continuity, /mnt/disk/dohc/host-data already hold data",
    ],
    [[record], "/mnt/disk/dohc/continuity already holds data"],
    [[database], "/mnt/disk/dohc/sync-relay already holds data"],
    [["/continuity/history/continuity.sqlite"], "/mnt/disk/dohc/continuity already holds data"],
    [
      [database, snapshotState],
      "/mnt/disk/dohc/sync-relay, /mnt/disk/dohc/snapshots already hold data",
    ],
  ];
  for (const [files, holding] of refusals) {
    assert.equal(
      result(relayCheck(files), true),
      `${holding}. A first start needs empty disk folders. Start without --first-start.`,
      files.join(),
    );
  }
  // Leftover host data alone still refuses a first start, which would otherwise run on another deployment's host state.
  assert.equal(
    result(relayCheck([hostData]), true),
    "/mnt/disk/dohc/host-data already holds data. A first start needs empty disk folders. " +
      "Check that DOHC_DATA_DIRECTORY names a new deployment folder.",
  );
  assert.equal(
    result(relayCheck([snapshotState]), true),
    "/mnt/disk/dohc/snapshots already holds data. A first start needs empty disk folders. " +
      "Check that DOHC_DATA_DIRECTORY names a new deployment folder.",
  );
  for (const files of [[record], [database]]) {
    assert.match(
      result(relayCheck(files), false),
      /The relay deployment in \/mnt\/disk\/dohc is missing its record or its database/,
      files.join(),
    );
  }
  for (const check of [
    relayCheck([], true),
    { status: 1, stdout: "" },
    { status: 125, stdout: "" },
    { status: null },
    { status: 0, stdout: "" },
    { status: 0, stdout: "Creating network\n" },
    { status: 1, stdout: empty.stdout },
    { status: 0, stdout: '{"deployment":false,"holding":["other"]}\n' },
  ]) {
    for (const firstStart of [false, true])
      assert.match(
        result(check, firstStart),
        /Could not check the data disk in \/mnt\/disk\/dohc/,
        JSON.stringify(check),
      );
  }
});

const RESET = Symbol("!reset");
const overlaySchema = YAML11_SCHEMA.withTags(
  defineScalarTag("!reset", { resolve: () => RESET }),
  defineMappingTag("!reset", {
    create: () => RESET,
    addPair: () => "",
    has: () => false,
    keys: () => [],
    get: () => undefined,
  }),
  defineSequenceTag("!override", {
    create: () => [],
    addItem: (items, value) => {
      items.push(value);
    },
  }),
);

// Each service's dependencies after Compose merges the files: a later file adds to them, and !reset removes them or the service.

const externalOverlay = () =>
  load(readFileSync("tools/self-host/compose.external-postgres.yml", "utf8"), {
    schema: overlaySchema,
  });
const external = () => ({
  ...settings(),
  DOHC_POSTGRES_HOST: "db.provider.invalid",
  DOHC_POSTGRES_PORT: "25060",
  DOHC_POSTGRES_CA_FILE: "/etc/dohc/provider-ca.pem",
  POSTGRES_PASSWORD: "provider-password",
});

const providerCa = (t) => {
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (path, ...rest) =>
    path === "/etc/dohc/postgres-ca.pem" ? "provider CA" : read(path, ...rest),
  );
};

test("services reach an external database only over TLS that verifies its certificate against the provider CA", (t) => {
  providerCa(t);
  const env = {
    POSTGRES_USER: "dohc admin",
    POSTGRES_PASSWORD: "p@ss/word?#",
    POSTGRES_DB: "dohc",
  };
  assert.equal(postgresUrl(env), "postgres://dohc%20admin:p%40ss%2Fword%3F%23@postgres:5432/dohc");
  const url = new URL(
    postgresUrl({ ...env, DOHC_POSTGRES_HOST: "db.provider.invalid", DOHC_POSTGRES_PORT: "25060" }),
  );
  assert.equal(url.host, "db.provider.invalid:25060");
  assert.equal(decodeURIComponent(url.password), "p@ss/word?#");
  assert.deepEqual(
    [...url.searchParams],
    [
      ["sslmode", "verify-full"],
      ["sslrootcert", externalOverlay().services["workspace-api"].volumes[0].target],
    ],
  );
});

// Runs the start checks with an external database on Docker volumes. `calls` names each service a check ran.
const externalChecks = (options, { accounts = "missing", relay = relayCheck([]) } = {}) => {
  const calls = [];
  const checks = deploymentChecks(
    ".env.self-host",
    external(),
    (args) => {
      assert.ok(
        args.includes("tools/self-host/compose.external-postgres.yml") &&
          !args.includes("tools/self-host/compose.data-disk.yml"),
      );
      if (args.includes("check-accounts")) {
        calls.push("check-accounts");
        return { status: 0, stdout: `${accounts}\n` };
      }
      if (args.includes("relay-initialize")) {
        calls.push("relay-initialize");
        return relay;
      }
      throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
    },
    options,
  );
  return { checks, calls };
};

const deployed = relayCheck(["/continuity/deployment.json", "/data/sync-relay.sqlite"]);

test("with an external database, every start but the first refuses an empty database before Compose starts it", () => {
  const later = { start: true, firstStart: false };
  const refused = externalChecks(later, { relay: deployed }).checks;
  assert.deepEqual(
    refused.map(([name]) => name),
    ["relay deployment", "accounts database"],
  );
  assert.match(refused[1][1], /holds no dohc accounts/);
  assert.deepEqual(externalChecks(later, { accounts: "present", relay: deployed }), {
    checks: [
      ["relay deployment", ""],
      ["accounts database", ""],
    ],
    calls: ["relay-initialize", "check-accounts"],
  });
  assert.deepEqual(externalChecks({ start: true, firstStart: true }), {
    checks: [["relay deployment", ""]],
    calls: ["relay-initialize"],
  });
  assert.deepEqual(externalChecks({ start: false, firstStart: false }), { checks: [], calls: [] });
  assert.deepEqual(
    deploymentChecks(".env.self-host", settings(), () => assert.fail("Docker ran"), later),
    [],
  );
});

test("the data directory must be an absolute folder without parent segments", () => {
  for (const value of [undefined, "", "/mnt/disk/dohc", "/mnt/HC_Volume_1234/dohc.data"]) {
    assert.deepEqual(validateSettings({ ...settings(), DOHC_DATA_DIRECTORY: value }), []);
  }
  for (const value of [
    "relative/dohc",
    "/",
    "/mnt/disk/",
    "/mnt/../etc",
    "/mnt/./disk",
    "/mnt/disk,dohc",
    "/mnt/disk dohc",
    "C:/dohc",
  ]) {
    assert.ok(
      validateSettings({ ...settings(), DOHC_DATA_DIRECTORY: value }).some((error) =>
        error.includes("DOHC_DATA_DIRECTORY"),
      ),
      value,
    );
  }
});

test("every gateway refuses internal paths before proxy handles", () => {
  for (const file of ["Caddyfile", "Caddyfile.private", "Caddyfile.cloudflare"]) {
    const config = readFileSync(`tools/self-host/${file}`, "utf8");
    assert.match(config, /@internal path \/internal\/\*\s+handle @internal \{\s+respond 404\s+\}/);
    assert.ok(config.indexOf("handle @internal") < config.indexOf("handle @account"));
    assert.ok(config.indexOf("handle @internal") < config.indexOf("handle @relay"));
    assert.ok(config.indexOf("handle @internal") < config.indexOf("handle {"));
  }
  const apps = readFileSync("tools/self-host/Caddyfile.cloudflare-apps", "utf8");
  assert.match(apps, /@internal path \/internal\/\*\s+handle @internal \{\s+respond 404\s+\}/);
  assert.ok(apps.indexOf("handle @internal") < apps.indexOf("handle {"));
  assert.equal(
    compose.services["share-web"].environment.DOHC_SHARE_WEB_INTERNAL_HOSTS,
    "share-web:1790",
  );
});

test("every gateway imports the operator's routes after it refuses internal paths and before share links", () => {
  for (const file of ["Caddyfile", "Caddyfile.private", "Caddyfile.cloudflare"]) {
    const config = readFileSync(`tools/self-host/${file}`, "utf8");
    const routes = config.indexOf("import /etc/caddy/routes.d/*.caddy\n");
    assert.ok(routes > config.indexOf("handle @internal"), file);
    assert.ok(routes < config.indexOf("handle @account"), file);
    assert.ok(routes < config.indexOf("\n  handle {"), file);
    // Caddy imports nothing, without an error, when a glob matches no file. It allows one wildcard.
    assert.equal(config.match(/routes\.d\/[^\n]*/)[0].split("*").length, 2, file);
  }
});

test("operator routes and Compose file are opt-in, validated, mounted read-only and restart the gateway when they change", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dohc-operator-hooks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const routes = join(root, "routes"),
    extra = join(root, "billing.yml");
  mkdirSync(routes);
  writeFileSync(extra, "services: {}\n");
  const baseline = settings();
  assert.equal(baseline.DOHC_CADDY_ROUTES_DIR, "");
  assert.equal(baseline.DOHC_EXTRA_COMPOSE_FILE, "");
  assert.deepEqual(validateSettings(baseline), []);
  const unset = composeArgs(".env.self-host", baseline, "up");
  assert.ok(!unset.some((arg) => /caddy-routes|billing/.test(arg)));
  const bundled = gatewayConfigFiles(baseline, "/release");
  assert.equal(bundled.length, 1);
  assert.match(bundled[0], /Caddyfile$/);

  const hooked = {
    ...baseline,
    DOHC_BEHIND_CLOUDFLARE: "1",
    DOHC_CADDY_ROUTES_DIR: routes,
    DOHC_EXTRA_COMPOSE_FILE: extra,
  };
  // Windows test paths are not POSIX server paths, so only the shape check below runs there.
  if (process.platform !== "win32") assert.deepEqual(validateSettings(hooked), []);
  const args = composeArgs(".env.self-host", hooked, "up");
  // Cloudflare's overlay replaces the gateway's volumes, so the routes mount must come after it.
  const files = args.flatMap((arg, index) => (args[index - 1] === "-f" ? [arg] : []));
  assert.deepEqual(files.slice(-3), [
    "tools/self-host/compose.cloudflare.yml",
    "tools/self-host/compose.caddy-routes.yml",
    extra,
  ]);

  // An empty folder adds no file. Each .caddy file joins the gateway's configuration, in name order.
  const empty = gatewayConfigFiles(hooked, "/release");
  assert.deepEqual(empty, gatewayConfigFiles({ ...hooked, DOHC_CADDY_ROUTES_DIR: "" }, "/release"));
  const before = gatewayConfigHash(hooked, "/release");
  writeFileSync(
    join(routes, "b-billing.caddy"),
    "handle /billing/* {\n  reverse_proxy billing:8080\n}\n",
  );
  writeFileSync(join(routes, "a-status.caddy"), "handle /status {\n  respond 200\n}\n");
  writeFileSync(join(routes, "notes.txt"), "not a route");
  assert.deepEqual(
    gatewayConfigFiles(hooked, "/release")
      .slice(empty.length)
      .map((file) => file.slice(routes.length + 1)),
    ["a-status.caddy", "b-billing.caddy"],
  );
  const added = gatewayConfigHash(hooked, "/release");
  assert.notEqual(added, before);
  writeFileSync(
    join(routes, "b-billing.caddy"),
    "handle /billing/* {\n  reverse_proxy billing:9090\n}\n",
  );
  assert.notEqual(gatewayConfigHash(hooked, "/release"), added);

  const overlay = load(readFileSync("tools/self-host/compose.caddy-routes.yml", "utf8"), {
    schema: YAML11_SCHEMA,
  });
  assert.deepEqual(overlay.services.gateway.volumes, [
    {
      type: "bind",
      source: "${DOHC_CADDY_ROUTES_DIR:?Set DOHC_CADDY_ROUTES_DIR}",
      target: "/etc/caddy/routes.d",
      read_only: true,
      bind: { create_host_path: false },
    },
  ]);
  for (const [name, value] of [
    ["DOHC_CADDY_ROUTES_DIR", "relative/routes"],
    ["DOHC_CADDY_ROUTES_DIR", "/missing/dohc-routes"],
    ["DOHC_CADDY_ROUTES_DIR", "/etc/../routes"],
    ["DOHC_EXTRA_COMPOSE_FILE", "billing.yml"],
    ["DOHC_EXTRA_COMPOSE_FILE", "/missing/billing.yml"],
  ])
    assert.ok(
      validateSettings({ ...baseline, [name]: value }).some((error) => error.includes(name)),
      `${name}=${value}`,
    );
  if (process.platform !== "win32") {
    assert.ok(
      validateSettings({ ...baseline, DOHC_CADDY_ROUTES_DIR: extra }).some((error) =>
        error.includes("DOHC_CADDY_ROUTES_DIR"),
      ),
    );
    assert.ok(
      validateSettings({ ...baseline, DOHC_EXTRA_COMPOSE_FILE: routes }).some((error) =>
        error.includes("DOHC_EXTRA_COMPOSE_FILE"),
      ),
    );
  }
});

test("the relay's publication feed key is optional and, when set, at least 32 characters", () => {
  assert.equal(
    compose.services["sync-relay"].environment.DOHC_RELAY_PUBLICATION_FEED_KEY,
    "${DOHC_RELAY_PUBLICATION_FEED_KEY:-}",
  );
  assert.deepEqual(
    validateSettings({ ...settings(), DOHC_RELAY_PUBLICATION_FEED_KEY: "k".repeat(32) }),
    [],
  );
  const errors = validateSettings({
    ...settings(),
    DOHC_RELAY_PUBLICATION_FEED_KEY: "k".repeat(31),
  });
  assert.deepEqual(errors, [
    "DOHC_RELAY_PUBLICATION_FEED_KEY must contain at least 32 characters, got 31. Leave it empty to turn the feed off.",
  ]);
});

test("every gateway bounds relay bodies at the relay's largest JSON cap, except streamed Collection bodies", () => {
  for (const file of ["Caddyfile", "Caddyfile.private", "Caddyfile.cloudflare"]) {
    const config = readFileSync(`tools/self-host/${file}`, "utf8");
    const relay = config.slice(
      config.indexOf("handle @relay {"),
      config.indexOf("reverse_proxy sync-relay"),
    );
    const bounded =
      /@relayBounded not path_regexp (\S+)\n\s+request_body @relayBounded \{\s+max_size 28MiB\s+\}/.exec(
        relay,
      );
    assert.ok(bounded, file);
    const unbounded = new RegExp(bounded[1]);
    for (const path of [
      "/sync/w1/datasets/d1/imports/t1",
      "/sync/w1/datasets/d1/upload",
      "/sync/shares/s1/datasets/d1/upload",
      "/sync/w1/app-publications/p1/backend/upload",
      "/sync/link/app-publications/p1/backend/upload",
      "/sync/w1/ops/collectionAttachmentUpload",
    ]) {
      assert.ok(unbounded.test(path), `${file}: ${path}`);
    }
    for (const path of [
      "/sync/w1/log",
      "/sync/w1/blobs/abc",
      "/sync/w1/datasets/d1/invoke",
      "/sync/w1/datasets/d1/upload/x",
      "/sync/shares/s1/datasets/d1/imports/t1",
      "/sync/w1/datasets/d1/imports/t1/x",
      "/sync/w1/app-publications/p1/backend/invoke",
      "/sync/w1/ops/collectionEdit",
      "/sync/w1/ops/collectionAttachmentUploadx",
    ]) {
      assert.ok(!unbounded.test(path), `${file}: ${path}`);
    }
  }
});

test("automatic initialization cannot overwrite orphaned data or continuity", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-bootstrap-"));
  try {
    const data = join(root, "data"),
      continuity = join(root, "continuity"),
      config = join(continuity, "deployment.json");
    mkdirSync(data);
    mkdirSync(continuity);
    assert.equal(relayInitializationRequired(config, data, continuity), true);
    writeFileSync(join(data, "sync-relay.sqlite"), "existing");
    assert.throws(
      () => relayInitializationRequired(config, data, continuity),
      /Preserve both volumes/,
    );
    writeFileSync(config, "{}");
    assert.equal(relayInitializationRequired(config, data, continuity), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rollingUpdateSteps updates services in dependency order and stops disabled snapshots", () => {
  const running = new Set(["postgres", "workspace-api", "sync-relay", "share-web", "gateway"]);
  const bundled = rollingUpdateSteps(settings(), running);
  assert.deepEqual(
    bundled.map((step) => step.at(-1)),
    ["postgres", "postgres-migrate", "gateway", "sync-relay", "share-web"],
  );
  assert.deepEqual(bundled[3].slice(-2), ["workspace-api", "sync-relay"]);

  const externalWithSnapshots = rollingUpdateSteps(
    { ...settings(), DOHC_POSTGRES_HOST: "db.team.invalid", DOHC_SNAPSHOT_S3_BUCKET: "bucket" },
    running,
  );
  assert.deepEqual(
    externalWithSnapshots.map((step) => step.at(-1)),
    ["postgres-migrate", "gateway", "sync-relay", "share-web", "relay-snapshot"],
  );

  const disabledSnapshots = rollingUpdateSteps(settings(), new Set([...running, "relay-snapshot"]));
  assert.deepEqual(disabledSnapshots.slice(-2), [
    ["--profile", "snapshots", "stop", "relay-snapshot"],
    ["--profile", "snapshots", "rm", "-f", "relay-snapshot"],
  ]);

  const withExtra = rollingUpdateSteps(settings(), running, [
    "relay-initialize",
    "billing",
    "abuse-guard",
    "billing",
  ]);
  assert.deepEqual(withExtra.at(-1), [
    "up",
    "-d",
    "--no-deps",
    "--wait",
    "--wait-timeout",
    String(startupWaitSeconds),
    "billing",
    "abuse-guard",
  ]);

  const classified = extraComposeServices({
    services: {
      ...compose.services,
      "billing-db": { image: "postgres:17", restart: "unless-stopped" },
      "billing-migrate": {
        image: "billing:v1",
        restart: "no",
        depends_on: {
          "billing-db": { condition: "service_healthy" },
        },
      },
      "billing-backfill": {
        image: "billing:v1",
        restart: "no",
        depends_on: {
          "billing-migrate": { condition: "service_completed_successfully" },
        },
      },
      billing: {
        image: "billing:v1",
        restart: "no",
        depends_on: {
          "billing-backfill": { condition: "service_completed_successfully" },
        },
      },
      "abuse-guard": { image: "guard:v1", restart: "unless-stopped" },
    },
  });
  // Prerequisites start before dependents across both classes (billing-db -> billing-migrate -> billing-backfill -> billing),
  // while a service with `restart: "no"` that nothing awaits for completion stays long-running.
  assert.deepEqual(classified.oneShot, ["billing-migrate", "billing-backfill"]);
  assert.deepEqual(classified.longRunning, ["abuse-guard", "billing-db", "billing"]);

  const withOneShot = rollingUpdateSteps(settings(), running, classified);
  assert.deepEqual(withOneShot.slice(-4), [
    [
      "up",
      "-d",
      "--no-deps",
      "--wait",
      "--wait-timeout",
      String(startupWaitSeconds),
      "abuse-guard",
      "billing-db",
    ],
    [
      "up",
      "--no-deps",
      "--force-recreate",
      "--exit-code-from",
      "billing-migrate",
      "billing-migrate",
    ],
    [
      "up",
      "--no-deps",
      "--force-recreate",
      "--exit-code-from",
      "billing-backfill",
      "billing-backfill",
    ],
    ["up", "-d", "--no-deps", "--wait", "--wait-timeout", String(startupWaitSeconds), "billing"],
  ]);

  assert.deepEqual(
    [
      ...completedComposeServices(
        [
          JSON.stringify({ Service: "billing-migrate", State: "exited", ExitCode: 0, Labels: "" }),
          JSON.stringify({
            Service: "billing-migrate",
            State: "exited",
            ExitCode: 1,
            Labels: "com.docker.compose.oneoff=True",
          }),
          JSON.stringify({ Service: "seed-job", State: "exited", ExitCode: 1, Labels: "" }),
          JSON.stringify({ Service: "still-running", State: "running", ExitCode: 0, Labels: "" }),
        ].join("\n"),
      ),
    ],
    ["billing-migrate"],
  );
  assert.deepEqual(
    [
      ...completedComposeServices(
        JSON.stringify([{ Service: "billing-migrate", State: "exited", ExitCode: 0 }]),
      ),
    ],
    ["billing-migrate"],
  );
  assert.deepEqual([...completedComposeServices("")], []);

  const sameKey = "s".repeat(32);
  assert.ok(
    validateSettings({
      ...settings(),
      DOHC_SHARE_WEB_SESSION_SEAL_KEY: sameKey,
      DOHC_RELAY_PUBLICATION_FEED_KEY: sameKey,
    }).some((message) => message.includes("DOHC_RELAY_PUBLICATION_FEED_KEY")),
  );
});
