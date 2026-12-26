import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { parseEnv } from "node:util";
import test from "node:test";
import { initialSettings } from "../self-host/bootstrap.mjs";
import * as config from "../self-host/config.mjs";
import { deploymentFolders, redactor, runDrive, secretNames } from "./drive.mjs";

const uuid = "0f3c9a52-6d1e-4b7a-9c2d-5e8f1a2b3c4d",
  bundle = "/srv/dohc-release",
  envFile = "/etc/dohc/drive.env";
const revision = "a".repeat(40),
  imageId = `sha256:${"b".repeat(64)}`,
  image = `dohc-self-host:${revision}`;
const files = [
  "docker-compose.self-host.yml",
  "scripts/check-self-host.mjs",
  "scripts/self-host/move.mjs",
  "tools/self-host/config.mjs",
];
const baseSettings = () => ({
  ...parseEnv(readFileSync(new URL("../../.env.self-host.example", import.meta.url), "utf8")),
  ...initialSettings({ origin: "https://drive.team.invalid", image }),
  DOHC_BEHIND_CLOUDFLARE: "1",
  DOHC_DATA_DIRECTORY: "/mnt/drive/dohc",
  DOHC_POSTGRES_HOST: "db.provider.invalid",
  DOHC_POSTGRES_PORT: "5432",
  DOHC_POSTGRES_CA_FILE: "/etc/dohc/postgres-ca.pem",
  POSTGRES_DB: "dohc",
  POSTGRES_USER: "dohc",
  POSTGRES_PASSWORD: "provider-database-password",
  DOHC_SMTP_HOST: "smtp.provider.invalid",
  DOHC_SMTP_PORT: "2525",
  DOHC_SMTP_SECURE: "false",
  DOHC_SMTP_USER: "smtp-server-token",
  DOHC_SMTP_PASSWORD: "smtp-server-token",
  DOHC_SMTP_FROM: "noreply@drive.team.invalid",
  DOHC_SIGN_UP_EMAILS: "owner@team.invalid",
  DOHC_RELAY_APP_PUBLICATIONS: "1",
  DOHC_SHARE_WEB_APP_DOMAIN: "team-apps.invalid",
  DOHC_APP_TLS_CERT_FILE: "/etc/dohc/app-tls/cert.pem",
  DOHC_APP_TLS_KEY_FILE: "/etc/dohc/app-tls/key.pem",
  DOHC_SNAPSHOT_S3_ENDPOINT: "https://storage.provider.invalid",
  DOHC_SNAPSHOT_S3_BUCKET: "dohc-snapshots",
  DOHC_SNAPSHOT_S3_ACCESS_KEY_ID: "storage-access-key",
  DOHC_SNAPSHOT_S3_SECRET_ACCESS_KEY: "storage-secret-key",
  DOHC_SNAPSHOT_ALERT_EMAIL: "ops@team.invalid",
  DOHC_SNAPSHOT_HEARTBEAT_URL: "https://heartbeat.provider.invalid/ping/private-check",
  DOHC_DISK_HEARTBEAT_URL: "https://heartbeat.provider.invalid/ping/private-disk-check",
  DOHC_RELAY_SECRET_KEYS: "drive-2026:relay-secret-key-with-at-least-32-bytes",
  DOHC_RELAY_PUBLICATION_FEED_KEY: "drive-publication-feed-key-with-32-or-more-characters",
  DOHC_RELAY_ACCOUNT_PLAN_KEY: "billing-plan-key-with-at-least-32-characters",
  DOHC_AUTH_GOOGLE_CLIENT_SECRET: "google-oauth-client-secret-placeholder",
  DOHC_AUTH_GITHUB_CLIENT_SECRET: "github-oauth-client-secret-placeholder",
});

const stat = (kind, { mode = kind === "dir" ? 0o700 : 0o600, uid = 0, gid = 0, dev = 2 } = {}) => ({
  isFile: () => kind === "file",
  isDirectory: () => kind === "dir",
  mode: (kind === "dir" ? 0o040000 : 0o100000) | mode,
  uid,
  gid,
  dev,
});

/**
 * An in-memory Drive host. The volume starts mounted unless `mounted` is false; a successful `mount` call mounts it.
 * `child` is the raw output of the release command. Every command the wrapper runs is recorded in `calls`.
 * `disk` is the volume's statfs result. Each disk check ping gets the next response in `pingStatuses`.
 */
function driveHost({
  settings = baseSettings(),
  mounted = true,
  otherMounts = [],
  devices = ["/dev/sda"],
  mountPoint = [],
  mountStatus = 0,
  stats = {},
  accounts = "missing",
  child = "",
  childStatus = 0,
  disk = { blocks: 1000, bfree: 800, bavail: 750 },
  pingStatuses = [200],
} = {}) {
  const calls = [],
    written = [],
    pings = [];
  const state = { mounted };
  const releaseJson = {
    version: 1,
    revision,
    dirty: false,
    image,
    imageId,
    platform: "linux/amd64",
    files,
    archive: "services.tar",
  };
  const host = {
    platform: "linux",
    arch: "x64",
    uid: 0,
    lstat(path) {
      if (Object.hasOwn(stats, path)) return stats[path];
      if (path === envFile) return stat("file");
      if (path === `${bundle}/release.json` || files.some((file) => path === `${bundle}/${file}`))
        return stat("file", { mode: 0o644 });
      if (path === "/etc/dohc/postgres-ca.pem" || path === "/etc/dohc/app-tls/cert.pem")
        return stat("file", { mode: 0o644, dev: 1 });
      if (path === "/etc/dohc/app-tls/key.pem") return stat("file", { dev: 1 });
      if (path === "/mnt/drive") return stat("dir", { mode: 0o755, dev: state.mounted ? 2 : 1 });
      if (!state.mounted) return undefined;
      if (path === "/mnt/drive/dohc") return stat("dir", { mode: 0o755 });
      if (deploymentFolders.some((name) => path === `/mnt/drive/dohc/${name}`))
        return stat("dir", { uid: 1000, gid: 1000 });
    },
    readFile(path) {
      if (path === envFile)
        return Object.entries(settings)
          .filter(([, value]) => value !== undefined)
          .map(([key, value]) => `${key}='${value}'\n`)
          .join("");
      if (path === `${bundle}/release.json`) return JSON.stringify(releaseJson);
      throw new Error(`Unexpected read of ${path}`);
    },
    readdir(path) {
      assert.equal(path, "/mnt/drive");
      return mountPoint;
    },
    statfs(path) {
      assert.equal(path, "/mnt/drive");
      return disk;
    },
    async ping(url, body) {
      pings.push({ url, body });
      assert.ok(pings.length <= pingStatuses.length, "one ping too many");
      return pingStatuses[pings.length - 1];
    },
    loadConfig(path) {
      assert.equal(path, bundle);
      return config;
    },
    write: (text) => written.push(text),
    async run(command, args, options = {}) {
      calls.push({ command, args, cwd: options.cwd });
      if (command === "docker" && args[0] === "compose") {
        assert.deepEqual(args.slice(-6), [
          "run",
          "--rm",
          "--no-deps",
          "-T",
          "postgres-migrate",
          "check-accounts",
        ]);
        assert.equal(options.cwd, bundle);
        return accounts === null
          ? { status: 1, stdout: "" }
          : { status: 0, stdout: `${accounts}\n` };
      }
      if (command === "docker") {
        assert.deepEqual(args.slice(0, 2), ["image", "inspect"]);
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              Id: imageId,
              Os: "linux",
              Architecture: "amd64",
              Config: { Labels: { "org.opencontainers.image.revision": revision } },
            },
          ]),
        };
      }
      if (command === "blkid") {
        assert.deepEqual(args, ["-c", "/dev/null", "-t", `UUID=${uuid}`, "-o", "device"]);
        return devices.length
          ? { status: 0, stdout: devices.map((device) => `${device}\n`).join("") }
          : { status: 2, stdout: "" };
      }
      if (command === "ip") return { status: 0, stdout: "[]" };
      if (command === "findmnt") {
        const list = [
          {
            target: "/",
            source: "/dev/vda1",
            uuid: "11111111-2222-4333-8444-555555555555",
            fstype: "ext4",
          },
          ...otherMounts,
          ...(state.mounted
            ? [{ target: "/mnt/drive", source: "/dev/sda", uuid, fstype: "ext4" }]
            : []),
        ];
        return { status: 0, stdout: JSON.stringify({ filesystems: list }) };
      }
      if (command === "mount") {
        if (mountStatus === 0) state.mounted = true;
        return { status: mountStatus, stdout: "" };
      }
      if (command === process.execPath) {
        options.onOutput(child.slice(0, 7));
        options.onOutput(child.slice(7));
        return { status: childStatus, stdout: child };
      }
      throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
    },
  };
  return { host, calls, output: () => written.join(""), state, pings };
}

const options = (command, extra = {}) => ({
  command,
  bundle,
  envFile,
  volumeUuid: uuid,
  firstStart: false,
  ...extra,
});
const releaseCall = (calls) => calls.find((call) => call.command === process.execPath);
// None of these may ever run: the wrapper never formats, partitions or creates storage, and never changes Docker state itself.
const forbidden =
  /^(mkfs.*|mke2fs|wipefs|parted|fdisk|sgdisk|mkdir|install|chown|chmod|umount|losetup)$/;
const accountsCheck = (call) => call.command === "docker" && call.args[0] === "compose";
const assertSafe = (calls) => {
  for (const call of calls) {
    assert.doesNotMatch(posix.basename(call.command), forbidden, call.command);
    if (call.command === "docker" && !accountsCheck(call))
      assert.deepEqual(call.args.slice(0, 2), ["image", "inspect"]);
  }
};

test("start runs a first start only when asked, and every other start as a normal start", async () => {
  const normal = driveHost();
  await runDrive(options("start"), normal.host);
  assert.deepEqual(releaseCall(normal.calls).args, [
    "scripts/check-self-host.mjs",
    "--start",
    "--env-path",
    envFile,
  ]);
  assert.doesNotMatch(normal.output(), /First start/);
  assert.ok(!normal.calls.some(accountsCheck));
  const first = driveHost();
  await runDrive(options("start", { firstStart: true }), first.host);
  assert.deepEqual(releaseCall(first.calls).args, [
    "scripts/check-self-host.mjs",
    "--start",
    "--first-start",
    "--env-path",
    envFile,
  ]);
  assert.ok(first.calls.findIndex(accountsCheck) < first.calls.indexOf(releaseCall(first.calls)));
  assert.match(first.output(), /First start: the release creates a new relay deployment/);
  assertSafe(first.calls);
  for (const command of ["check", "start"]) {
    const { host, calls } = driveHost({ mounted: false });
    await assert.rejects(
      runDrive(options(command), host),
      new RegExp(`Volume ${uuid} is not mounted at /mnt/drive`),
    );
    assert.ok(
      !calls.some((call) => call.command === "mount" || call.command === process.execPath),
      command,
    );
  }
});

test("a first start refuses a database that already holds accounts, or one it cannot check, before the release runs", async () => {
  const paired = driveHost({ settings: { ...baseSettings(), DOHC_RECOVERY_NAMESPACE: uuid } });
  await assert.rejects(
    runDrive(options("start", { firstStart: true }), paired.host),
    /Paired recovery/,
  );
  assert.ok(!paired.calls.some(accountsCheck));
  for (const [accounts, message] of [
    ["mismatch", /account store is paired/],
    ["paired", /account store is paired/],
    ["unsafe", /can lose account changes it has confirmed.*fsync/],
    [
      "present",
      /already holds dohc accounts.*run start without --first-start.*Recover from total loss/,
    ],
    [null, /Could not check database dohc on db\.provider\.invalid/],
  ]) {
    const { host, calls } = driveHost({ accounts });
    await assert.rejects(
      runDrive(options("start", { firstStart: true }), host),
      message,
      String(accounts),
    );
    assert.equal(releaseCall(calls), undefined);
  }
});

test("move mounts the attached volume by UUID, keeps every deployment folder, then runs the release move", async () => {
  const { host, calls, output, state } = driveHost({ mounted: false });
  await runDrive(options("move"), host);
  assert.equal(state.mounted, true);
  assert.deepEqual(calls.find((call) => call.command === "mount").args, [
    "-o",
    "nodev,nosuid,noexec",
    `UUID=${uuid}`,
    "/mnt/drive",
  ]);
  assert.deepEqual(releaseCall(calls), {
    command: process.execPath,
    args: ["scripts/self-host/move.mjs", "--env-path", envFile],
    cwd: bundle,
  });
  assert.ok(
    calls.findIndex((call) => call.command === "mount") < calls.indexOf(releaseCall(calls)),
  );
  assert.match(output(), new RegExp(`Mounting volume ${uuid} at /mnt/drive\\.`));
  assertSafe(calls);
  const mounted = driveHost();
  await runDrive(options("move"), mounted.host);
  assert.ok(!mounted.calls.some((call) => call.command === "mount"));
  assert.ok(releaseCall(mounted.calls));
});

test("move refuses without the attached volume, or with anything else at the mount point, and never runs the release", async () => {
  const refusals = [
    [
      { devices: [] },
      /No attached volume has filesystem UUID .* never attaches, formats or creates a volume/,
    ],
    [
      { devices: ["/dev/sda", "/dev/sdb"] },
      /Devices \/dev\/sda, \/dev\/sdb all have filesystem UUID .* Detach every copy/,
    ],
    [
      { stats: { "/mnt/drive": undefined } },
      /Create \/mnt\/drive as an empty folder .* never creates it/,
    ],
    [{ mountPoint: ["lost+found"] }, /Create \/mnt\/drive as an empty folder/],
    [{ mountStatus: 32 }, /Could not mount volume/],
    [
      {
        otherMounts: [
          {
            target: "/mnt/drive",
            source: "/dev/sdb",
            uuid: "99999999-8888-4777-8666-555555555555",
            fstype: "ext4",
          },
        ],
      },
      /Another filesystem is mounted at \/mnt\/drive/,
    ],
    [
      { otherMounts: [{ target: "/mnt/other", source: "/dev/sda", uuid, fstype: "ext4" }] },
      /is mounted at \/mnt\/other, not \/mnt\/drive/,
    ],
  ];
  for (const [setup, message] of refusals) {
    const { host, calls } = driveHost({ mounted: false, ...setup });
    await assert.rejects(runDrive(options("move"), host), message, JSON.stringify(setup));
    assert.equal(releaseCall(calls), undefined, JSON.stringify(setup));
    assertSafe(calls);
  }
});

test("no secret reaches the terminal, in release output or in errors", async () => {
  const vapid = createECDH("prime256v1");
  vapid.setPrivateKey(Buffer.alloc(32, 1));
  const settings = {
      ...baseSettings(),
      DOHC_RELAY_PUSH_VAPID_PRIVATE_KEY: vapid.getPrivateKey("base64url"),
      DOHC_RELAY_PUSH_VAPID_PUBLIC_KEY: vapid.getPublicKey("base64url"),
      DOHC_RELAY_PUSH_VAPID_SUBJECT: "mailto:admin@team.invalid",
    },
    secrets = secretNames.map((name) => settings[name]).filter(Boolean);
  assert.equal(secrets.length, secretNames.length);
  const child = `${secrets.join(" ")}\npostgres://dohc:${encodeURIComponent(settings.POSTGRES_PASSWORD)}@db.provider.invalid/dohc\nlast line without newline`;
  const failed = driveHost({ settings, child, childStatus: 1 });
  await assert.rejects(runDrive(options("start"), failed.host), /The release start command failed/);
  const output = failed.output();
  for (const secret of secrets) assert.ok(!output.includes(secret), secret);
  assert.match(output, /\[redacted\]/);
  assert.match(output, /last line without newline\n$/);
  const redact = redactor(settings);
  assert.equal(redact(settings.DOHC_RELAY_PUSH_VAPID_PRIVATE_KEY), "[redacted]");
  assert.equal(
    redact(`token ${settings.DOHC_SMTP_PASSWORD} and ${settings.DOHC_SNAPSHOT_HEARTBEAT_URL}`),
    "token [redacted] and [redacted]",
  );
  assert.equal(redact("drive.team.invalid"), "drive.team.invalid");
  assert.equal(
    redact(`x-dohc-publication-feed-key: ${settings.DOHC_RELAY_PUBLICATION_FEED_KEY}`),
    "x-dohc-publication-feed-key: [redacted]",
  );
});

test("a secret setting that spans lines refuses before anything runs, without its value", async () => {
  const { host, calls } = driveHost({
    settings: { ...baseSettings(), DOHC_SMTP_PASSWORD: "first-half\nsecond-half" },
  });
  assert.match(parseEnv(host.readFile(envFile)).DOHC_SMTP_PASSWORD, /\n/);
  await assert.rejects(
    runDrive(options("check"), host),
    (error) =>
      /Put DOHC_SMTP_PASSWORD on one line/.test(error.message) &&
      !/first-half|second-half/.test(error.message),
  );
  assert.deepEqual(calls, []);
});

const watch = (extra = {}) => ({
  command: "disk-watch",
  envFile,
  volumeUuid: uuid,
  limit: 70,
  ...extra,
});
const diskUrl = baseSettings().DOHC_DISK_HEARTBEAT_URL;

test("disk-watch retries a rejected report and stops after success or three attempts", async () => {
  const retry = driveHost({ pingStatuses: [503, 204] });
  await runDrive(watch(), retry.host);
  assert.deepEqual(
    retry.pings.map((ping) => ping.url),
    [diskUrl, diskUrl],
  );

  const failure = driveHost({ pingStatuses: [503, 503, 503] });
  await assert.rejects(runDrive(watch(), failure.host), /disk check did not accept this report/);
  assert.equal(failure.pings.length, 3);
});

test("disk-watch reports a failure when the volume reaches the limit, or is not the mounted volume", async () => {
  const full = driveHost({ disk: { blocks: 1000, bfree: 300, bavail: 300 } });
  await assert.rejects(
    runDrive(watch(), full.host),
    /is 70% full\. The limit is 70%\. Make room on the volume or grow it\. Reported this to the disk check\./,
  );
  assert.deepEqual(
    full.pings.map((ping) => ping.url),
    [`${diskUrl}/fail`],
  );
  await runDrive(
    watch({ limit: 71 }),
    driveHost({ disk: { blocks: 1000, bfree: 300, bavail: 300 } }).host,
  );

  const unmounted = driveHost({ mounted: false });
  await assert.rejects(
    runDrive(watch(), unmounted.host),
    new RegExp(`Volume ${uuid} is not mounted at /mnt/drive. Reported this`),
  );
  assert.deepEqual(unmounted.pings, [
    { url: `${diskUrl}/fail`, body: `Volume ${uuid} is not mounted at /mnt/drive.` },
  ]);

  const other = driveHost({
    mounted: false,
    otherMounts: [
      {
        target: "/mnt/drive",
        source: "/dev/sdb",
        uuid: "99999999-2222-4333-8444-555555555555",
        fstype: "ext4",
      },
    ],
  });
  await assert.rejects(
    runDrive(watch(), other.host),
    /Another filesystem is mounted at \/mnt\/drive/,
  );
  assert.deepEqual(
    other.pings.map((ping) => ping.url),
    [`${diskUrl}/fail`],
  );
});

test("DOHC_DRIVE_OPEN_SIGN_UP=1 opens registration only when sign-up allowlist is empty and all account limits are set", async () => {
  const closed = driveHost({ settings: { ...baseSettings(), DOHC_SIGN_UP_EMAILS: "" } });
  await assert.rejects(runDrive(options("check"), closed.host), /DOHC_SIGN_UP_EMAILS/);

  const ambiguous = driveHost({
    settings: {
      ...baseSettings(),
      DOHC_DRIVE_OPEN_SIGN_UP: "1",
      DOHC_RELAY_ACCOUNT_QUOTA_BYTES: "2147483648",
      DOHC_RELAY_ACCOUNT_MAX_WORKSPACES: "3",
      DOHC_RELAY_ACCOUNT_MAX_PUBLICATIONS: "3",
    },
  });
  await assert.rejects(
    runDrive(options("check"), ambiguous.host),
    /cannot be combined with DOHC_SIGN_UP_EMAILS/,
  );

  const missingLimits = driveHost({
    settings: {
      ...baseSettings(),
      DOHC_SIGN_UP_EMAILS: "",
      DOHC_DRIVE_OPEN_SIGN_UP: "1",
      DOHC_RELAY_ACCOUNT_QUOTA_BYTES: "   ",
    },
  });
  await assert.rejects(
    runDrive(options("check"), missingLimits.host),
    /DOHC_RELAY_ACCOUNT_QUOTA_BYTES, DOHC_RELAY_ACCOUNT_MAX_WORKSPACES, DOHC_RELAY_ACCOUNT_MAX_PUBLICATIONS/,
  );

  const open = driveHost({
    settings: {
      ...baseSettings(),
      DOHC_SIGN_UP_EMAILS: "",
      DOHC_DRIVE_OPEN_SIGN_UP: "1",
      DOHC_RELAY_ACCOUNT_QUOTA_BYTES: "2147483648",
      DOHC_RELAY_ACCOUNT_MAX_WORKSPACES: "3",
      DOHC_RELAY_ACCOUNT_MAX_PUBLICATIONS: "3",
    },
  });
  await runDrive(options("check"), open.host);
  assert.ok(releaseCall(open.calls));
});
