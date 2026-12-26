import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopRoot = resolve(import.meta.dirname, "..");
const electronInstalled = "scripts/ensure-electron-installed.mjs";
const stages = [
  "scripts/stage-app-compiler.mjs",
  "scripts/stage-engine-reader.mjs",
  "scripts/stage-agent-probe.mjs",
  "scripts/stage-app-backend-runtime.mjs",
  "scripts/build-cli-bin.mjs",
];

/**
 * The build as lanes of steps: lanes run side by side, and a lane's steps in order. The renderer
 * bundle takes longer than everything else together and reads nothing the stages write, so it can
 * have a lane of its own. Two bundlers at once need more memory than the macOS release runner has,
 * so only a host that sets DOHC_DESKTOP_PARALLEL_BUILD=1 gets the second lane.
 */
export function buildLanes(env = process.env) {
  const steps = stages.map((script) => ({ script }));
  if (env.DOHC_DESKTOP_PARALLEL_BUILD !== "1") return [[...steps, { bundles: undefined }]];
  return [[...steps, { bundles: "main,preload" }], [{ bundles: "renderer" }]];
}

/** Runs every lane. The first failure stops the others, and is the one thrown once all have ended. */
export async function runLanes(lanes, runStep) {
  const stop = new AbortController();
  let failure;
  await Promise.all(
    lanes.map(async (lane) => {
      try {
        for (const step of lane) {
          if (stop.signal.aborted) return;
          await runStep(step, stop.signal);
        }
      } catch (error) {
        failure ??= error;
        stop.abort();
      }
    }),
  );
  if (failure) throw failure;
}

function run(args, { signal, env = process.env } = {}) {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: desktopRoot,
      env,
      stdio: "inherit",
      windowsHide: true,
    });
    const stop = () => child.kill();
    signal?.addEventListener("abort", stop, { once: true });
    child.once("error", reject);
    child.once("close", (code, exitSignal) => {
      signal?.removeEventListener("abort", stop);
      if (code === 0) done();
      else reject(new Error(`${args[0]} failed (${exitSignal ?? code}).`));
    });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = createRequire(import.meta.url).resolve("electron-vite/package.json");
  const electronVite = join(dirname(manifest), "bin/electron-vite.js");
  await run([electronInstalled]);
  await runLanes(buildLanes(), ({ script, bundles }, signal) =>
    script
      ? run([script], { signal })
      : run([electronVite, "build", ...process.argv.slice(2)], {
          signal,
          env: { ...process.env, DOHC_DESKTOP_BUNDLES: bundles },
        }),
  );
}
