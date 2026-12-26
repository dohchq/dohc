import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";

export async function stopService(child: ChildProcess, closed: Promise<void>): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    await closed;
    return;
  }
  // Allow the service's 10 s HTTP drain, then bound a wedged child's lifetime.
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  try {
    if (child.connected) {
      child.send("SIGTERM", (error) => {
        if (error) child.kill("SIGTERM");
      });
    } else {
      child.kill("SIGTERM");
    }
    await closed;
  } finally {
    clearTimeout(timer);
  }
}

// Both services accept SIGTERM over IPC so Windows can drain requests and stop engines.
export async function startService(
  service: "sync-relay" | "share-web",
  cwd: string,
  env: NodeJS.ProcessEnv,
  { timeoutMs = 30_000, loader = "tsx" }: { timeoutMs?: number; loader?: "tsx" | "tsx/esm" } = {},
) {
  const relay = service === "sync-relay";
  // Validate the authenticated relay's environment inside the child before its entry point runs.
  const guard = relay
    ? 'import { strict as assert } from "node:assert"; assert.equal(process.env.SYNC_RELAY_TEST_AUTH, undefined); assert.equal(process.env.DOHC_TEST_AUTH, undefined);'
    : "";
  const bootstrap = `${guard}process.on("message", (message) => { if (message === "SIGTERM") process.emit("SIGTERM"); }); await import("./src/main.ts");`;
  const child = spawn(
    process.execPath,
    ["--import", loader, "--input-type=module", "--eval", bootstrap],
    { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const close = () => stopService(child, closed);
  const { stdout, stderr } = child;
  assert.ok(stdout && stderr, `${service} needs output pipes.`);
  // Keep the relay's early service failure behind later engine output.
  const limit = relay ? 262_144 : 65_536;
  let output = "";
  const record = (chunk: Buffer) => {
    output = (output + String(chunk)).slice(-limit);
  };
  stdout.on("data", record);
  stderr.on("data", record);
  const listening = relay
    ? /SYNC_RELAY_LISTENING host=([^\s]+) port=(\d+)/u
    : /SHARE_WEB_LISTENING host=([^\s]+) port=(\d+)/u;
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${service} did not start. ${output}`)),
        timeoutMs,
      );
      const fail = (error: Error) => {
        clearTimeout(timer);
        reject(error);
      };
      child.once("error", fail);
      child.once("exit", (code) => fail(new Error(`${service} exited (${code}). ${output}`)));
      const ready = () => {
        const match = listening.exec(output);
        if (!match) return;
        stdout.off("data", ready);
        clearTimeout(timer);
        resolve(`http://${match[1]}:${match[2]}`);
      };
      stdout.on("data", ready);
    });
    return { url, close, output: () => output };
  } catch (error) {
    await close();
    throw error;
  }
}
