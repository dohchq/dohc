import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTestScratch } from "../workspaces/testTemp";
import { spawnRunnerGroup } from "./runnerGroup";

// An agent that starts a program of its own, then works until it is stopped.
const AGENT = `cat > "$1.prompt"; sleep 600 & echo "$$ $!" > "$1.part"; mv "$1.part" "$1"; wait`;
// Stands in for dohc: starts one run for each file named, then works until it is killed.
const HOST = `
  import { writeFileSync } from "node:fs";
  const [module, ...files] = process.argv.slice(1);
  const { spawnRunnerGroup } = await import(module);
  for (const file of files) {
    const run = spawnRunnerGroup("/bin/sh", ["-c", ${JSON.stringify(AGENT)}, "agent", file],
      { stdio: ["pipe", "ignore", "ignore"] }, (error) => { throw error; });
    writeFileSync(file + ".pid", String(run.pid));
    run.stdin.end("Prompt");
  }
  setInterval(() => undefined, 1000);
`;

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const pidsIn = (file: string) => readFileSync(file, "utf8").trim().split(" ").map(Number);
const waitFor = <T>(check: () => T) => vi.waitFor(check, { timeout: 10_000, interval: 20 });
const ended = (pids: number[]) => waitFor(() => expect(pids.filter(running)).toEqual([]));

function startHost(files: string[]) {
  const module = new URL("./runnerGroup.ts", import.meta.url).href;
  return spawn(process.execPath, ["--input-type=module", "-e", HOST, module, ...files], {
    stdio: ["ignore", "ignore", "inherit"],
  });
}

function watchers(): string[] {
  return execFileSync("ps", ["-eo", "ppid=,args="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => Number.parseInt(line, 10) === process.pid && line.includes("read -r group"));
}

function run(args: string[], command = "/bin/sh") {
  const errors: unknown[] = [];
  const child = spawnRunnerGroup(
    command,
    args,
    { stdio: ["pipe", "ignore", "ignore"], env: { PATH: process.env.PATH, "A.B": "kept" } },
    (error) => errors.push(error),
  );
  child.stdin?.on("error", () => undefined);
  child.stdin?.end("Prompt");
  return { child, errors };
}

describe.skipIf(process.platform === "win32")("a run on macOS and Linux", () => {
  it("ends with what it started when dohc is killed", async () => {
    const root = await createTestScratch("dohc-runner-group-");
    const files = [join(root, "first"), join(root, "second")];
    const host = startHost(files);
    await waitFor(() => expect(files.every((file) => existsSync(file))).toBe(true));
    const pids = files.flatMap(pidsIn);
    expect(pids).toHaveLength(4);
    expect(pids.every(running)).toBe(true);
    expect(readFileSync(`${files[0]}.prompt`, "utf8")).toBe("Prompt");
    host.kill("SIGKILL");
    await once(host, "exit");
    await ended(pids);
  });

  it("leaves another run alone when one is stopped", async () => {
    const root = await createTestScratch("dohc-runner-group-");
    const [first, second] = ["first", "second"].map((name) => {
      const file = join(root, name);
      return { file, ...run(["-c", AGENT, "agent", file]) };
    }) as [{ file: string } & ReturnType<typeof run>, { file: string } & ReturnType<typeof run>];
    await waitFor(() => expect(existsSync(first.file) && existsSync(second.file)).toBe(true));
    expect(watchers()).toHaveLength(2);
    process.kill(-first.child.pid!, "SIGTERM");
    expect(await once(first.child, "exit")).toEqual([null, "SIGTERM"]);
    await waitFor(() => expect(watchers()).toHaveLength(1));
    expect(pidsIn(second.file).every(running)).toBe(true);
    process.kill(-second.child.pid!, "SIGKILL");
    expect(await once(second.child, "exit")).toEqual([null, "SIGKILL"]);
    await waitFor(() => expect(watchers()).toEqual([]));
  });

  it("keeps its arguments, environment and exit code", async () => {
    const root = await createTestScratch("dohc-runner-group-");
    const file = join(root, "out");
    const program = `
      const { readFileSync, writeFileSync } = require("node:fs");
      const [file, ...args] = process.argv.slice(1);
      const input = readFileSync(0, "utf8");
      writeFileSync(file, JSON.stringify({ args, kept: process.env["A.B"], input }));
      process.exitCode = 7;
    `;
    const { child, errors } = run(["-e", program, file, "one two", "", "$x"], process.execPath);
    expect(await once(child, "exit")).toEqual([7, null]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      args: ["one two", "", "$x"],
      kept: "kept",
      input: "Prompt",
    });
    expect(errors).toEqual([]);
    await waitFor(() => expect(watchers()).toEqual([]));
  });
});
