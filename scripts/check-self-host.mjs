import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import {
  completedComposeServices,
  composeArgs,
  composeConfig,
  composeEnv,
  deploymentChecks,
  extraComposeServices,
  readSettings,
  rollingUpdateSteps,
  startupWaitSeconds,
  supportedComposeVersion,
  validateSettings,
} from "../tools/self-host/config.mjs";

const { values } = parseArgs({
  options: {
    start: { type: "boolean" },
    "first-start": { type: "boolean" },
    running: { type: "boolean" },
    "env-path": { type: "string", default: ".env.self-host" },
  },
});
const envFile = values["env-path"];
const docker = (args) =>
  spawnSync("docker", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const checks = [];
const record = (name, ok, detail = "") => {
  checks.push(ok);
  console.log(`[${ok ? "ok" : "missing"}] ${name}${detail ? ` - ${detail}` : ""}`);
};
const version = spawnSync("docker", ["compose", "version", "--short"], { encoding: "utf8" });
const supportedCompose = version.status === 0 && supportedComposeVersion(version.stdout ?? "");
record(
  "Docker Compose",
  supportedCompose,
  supportedCompose
    ? version.stdout.trim()
    : "Install Docker Compose 2.24.4 or newer with access to the Docker daemon.",
);
if (!existsSync(envFile))
  record(
    "self-host env file",
    false,
    `${envFile} is missing. Run: node tools/self-host/bootstrap.mjs init --origin https://HOST`,
  );
else {
  let settings;
  try {
    settings = readSettings(envFile);
  } catch (error) {
    record("self-host env file", false, error.message);
    settings = null;
  }
  const errors = settings ? validateSettings(settings) : [];
  if (settings) record("self-host env values", errors.length === 0, errors.join(" "));
  // Invalid settings never reach Docker or the database.
  if (settings && supportedCompose && errors.length === 0) {
    const compose = spawnSync("docker", composeArgs(envFile, settings, "config", "--services"), {
      encoding: "utf8",
    });
    const services = new Set((compose.stdout ?? "").trim().split(/\r?\n/).filter(Boolean));
    for (const service of [
      ...(settings.DOHC_POSTGRES_HOST ? [] : ["postgres"]),
      "postgres-migrate",
      "relay-initialize",
      "workspace-api",
      "sync-relay",
      "share-web",
      "gateway",
    ]) {
      record(`compose service:${service}`, compose.status === 0 && services.has(service));
    }
    let deploymentOk = true;
    if (compose.status === 0) {
      for (const [name, problem] of deploymentChecks(envFile, settings, docker, {
        start: Boolean(values.start),
        firstStart: Boolean(values["first-start"]),
      })) {
        record(name, !problem, problem);
        deploymentOk &&= !problem;
      }
    }
    if ((values.start || values.running) && compose.status === 0 && deploymentOk) {
      let upOk = true;
      let extra = { oneShot: [], longRunning: [] };
      try {
        extra = extraComposeServices(composeConfig(envFile, settings, docker));
      } catch (error) {
        record("compose extra services", false, error.message);
        upOk = false;
      }
      if (values.start && upOk) {
        let env;
        try {
          env = composeEnv(settings);
        } catch (error) {
          record("gateway configuration files", false, error.message);
          upOk = false;
        }
        const runUp = (...args) =>
          spawnSync("docker", composeArgs(envFile, settings, ...args), {
            stdio: "inherit",
            env,
          }).status === 0;
        if (upOk) {
          const before = spawnSync(
            "docker",
            composeArgs(envFile, settings, "ps", "--status", "running", "--services"),
            { encoding: "utf8", env },
          );
          const alreadyRunning = new Set(
            (before.stdout ?? "").trim().split(/\r?\n/).filter(Boolean),
          );
          if (!settings.DOHC_SNAPSHOT_S3_BUCKET) {
            const snapshotContainer = spawnSync(
              "docker",
              composeArgs(
                envFile,
                settings,
                "--profile",
                "snapshots",
                "ps",
                "--all",
                "--quiet",
                "relay-snapshot",
              ),
              { encoding: "utf8", env },
            );
            if (snapshotContainer.status === 0 && (snapshotContainer.stdout ?? "").trim()) {
              alreadyRunning.add("relay-snapshot");
            }
          }
          const rolling =
            !values["first-start"] &&
            before.status === 0 &&
            ["workspace-api", "sync-relay", "share-web", "gateway"].every((service) =>
              alreadyRunning.has(service),
            );
          if (rolling) {
            for (const step of rollingUpdateSteps(settings, alreadyRunning, extra)) {
              if (!runUp(...step)) {
                upOk = false;
                break;
              }
            }
          } else {
            upOk = runUp("up", "-d", "--wait", "--wait-timeout", String(startupWaitSeconds));
            if (upOk && !settings.DOHC_SNAPSHOT_S3_BUCKET && alreadyRunning.has("relay-snapshot")) {
              upOk =
                runUp("--profile", "snapshots", "stop", "relay-snapshot") &&
                runUp("--profile", "snapshots", "rm", "-f", "relay-snapshot");
            }
          }
        }
        record("compose startup", upOk);
      }
      if (upOk) {
        const ready = spawnSync(
          "docker",
          composeArgs(envFile, settings, "ps", "--status", "running", "--services"),
          { encoding: "utf8" },
        );
        const running = new Set((ready.stdout ?? "").trim().split(/\r?\n/).filter(Boolean));
        for (const service of [
          "workspace-api",
          "sync-relay",
          "share-web",
          "gateway",
          ...extra.longRunning,
        ])
          record(`running service:${service}`, ready.status === 0 && running.has(service));
        if (extra.oneShot.length) {
          const exited = spawnSync(
            "docker",
            composeArgs(envFile, settings, "ps", "--all", "--format", "json", ...extra.oneShot),
            { encoding: "utf8" },
          );
          let completed = new Set();
          let parseOk = exited.status === 0;
          if (parseOk) {
            try {
              completed = completedComposeServices(exited.stdout);
            } catch {
              parseOk = false;
            }
          }
          for (const service of extra.oneShot)
            record(`completed service:${service}`, parseOk && completed.has(service));
        }
        for (const service of ["workspace-api", "sync-relay", "share-web"]) {
          const health = spawnSync(
            "docker",
            composeArgs(
              envFile,
              settings,
              "exec",
              "-T",
              service,
              "node",
              "/app/tools/self-host/health.mjs",
              service,
            ),
            { stdio: "inherit" },
          );
          record(`ready service:${service}`, health.status === 0);
        }
      }
    }
    if ((values.start || values.running) && checks.every(Boolean)) {
      let lastError = "The public server did not respond.";
      const deadline = Date.now() + 60_000;
      let ok = false;
      do {
        try {
          const response = await fetch(`${settings.DOHC_PUBLIC_ORIGIN}/.well-known/dohc-server`, {
            signal: AbortSignal.timeout(5000),
            redirect: "error",
          });
          if (!response.ok)
            throw new Error(`Connection descriptor returned HTTP ${response.status}.`);
          const descriptor = await response.json();
          if (
            descriptor.version !== 1 ||
            ["authUrl", "relayUrl", "shareUrl"].some(
              (key) => descriptor[key] !== settings.DOHC_PUBLIC_ORIGIN,
            )
          )
            throw new Error("The connection descriptor does not match the configured origin.");
          const page = await fetch(`${settings.DOHC_PUBLIC_ORIGIN}/device`, {
            signal: AbortSignal.timeout(5000),
            redirect: "manual",
          });
          if (
            page.status !== 200 ||
            !(page.headers.get("content-type") ?? "").includes("text/html")
          )
            throw new Error("The device approval page is unavailable.");
          ok = true;
        } catch (error) {
          lastError = error.message;
        }
        if (!ok && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2000));
      } while (!ok && Date.now() < deadline);
      record(
        "public HTTPS connection and device approval",
        ok,
        ok ? settings.DOHC_PUBLIC_ORIGIN : lastError,
      );
      if (!ok && settings.DOHC_SERVER_NETWORK_ACCESS === "private")
        console.log("Configure the private route with: node tools/self-host/bootstrap.mjs network");
      const hairpinScript = `
        const {accessSync,constants} = require('node:fs');
        accessSync(process.env.DOHC_RELAY_ENGINE_EXECUTABLE,constants.X_OK);
        (async()=>{const response=await fetch(process.env.DOHC_RELAY_PUBLIC_ORIGIN+'/.well-known/dohc-server',{signal:AbortSignal.timeout(15000),redirect:'error'});
        if(!response.ok)throw Error('HTTP '+response.status);const value=await response.json();
        if(value.version!==1||value.relayUrl!==process.env.DOHC_RELAY_PUBLIC_ORIGIN)throw Error('Unexpected descriptor');})().catch(()=>{console.error('Relay cannot verify its public HTTPS origin. Check DNS, TLS, and host routing.');process.exitCode=1;});`;
      const hairpin = spawnSync(
        "docker",
        composeArgs(envFile, settings, "exec", "-T", "sync-relay", "node", "-e", hairpinScript),
        { stdio: "inherit" },
      );
      record("native executable and relay HTTPS reachability", hairpin.status === 0);
      // Replica sync uses the gateway, so check it after Compose has started every service.
      const automations = spawnSync(
        "docker",
        composeArgs(
          envFile,
          settings,
          "exec",
          "-T",
          "sync-relay",
          "node",
          "/app/tools/self-host/health.mjs",
          "sync-relay",
          "--automations",
        ),
        { stdio: "inherit" },
      );
      record("server automations", automations.status === 0);
    }
  }
}
if (checks.some((ok) => !ok)) process.exitCode = 1;
console.log(
  `Self-host check summary: ${checks.filter(Boolean).length}/${checks.length} checks passed.`,
);
