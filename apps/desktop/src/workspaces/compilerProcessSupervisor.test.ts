import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { runOwnedCompilerProcess } from "./compilerProcessSupervisor";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));

const bounds = {
  timeoutMs: 1_000,
  maxMemoryBytes: 256 * 1024 * 1024,
  maxProcesses: 8,
  maxInputBytes: 4096,
  maxOutputBytes: 4096,
  maxErrorBytes: 8192,
};
const runtime = {
  nodeExecutable: process.execPath,
  workerPath: `${process.cwd()}/worker.mjs`,
  ownerExecutable: `${process.cwd()}/compiler-owner.exe`,
};
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function owner() {
  vi.useFakeTimers();
  vi.stubGlobal(
    "process",
    Object.defineProperty(Object.create(process), "platform", { value: "win32" }),
  );
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 123,
    kill: vi.fn(() => {
      queueMicrotask(() => child.emit("close", null, "SIGKILL"));
      return true;
    }),
  });
  spawn.mockReturnValue(child);
  const running = runOwnedCompilerProcess(runtime, { input: Buffer.alloc(0), bounds });
  // Attach the rejection handler before advancing the deadline.
  const outcome = running.catch((error) => error);
  child.emit("spawn");
  return { child, outcome };
}

it("returns only compiler output on success", async () => {
  const { child, outcome } = owner();
  child.stdout.write("compiled");
  child.stderr.write("warning\n");
  child.emit("close", 0, null);
  expect(await outcome).toStrictEqual({ stdout: Buffer.from("compiled") });
});

it("keeps diagnostics on a failed exit", async () => {
  const { child, outcome } = owner();
  child.stderr.write("compile failed\n");
  child.emit("close", 1, null);
  expect(await outcome).toMatchObject({ reason: "exit", diagnostics: "compile failed\n" });
});

it("stops the compiler when diagnostics exceed the byte limit", async () => {
  const { child, outcome } = owner();
  child.stderr.write(Buffer.alloc(bounds.maxErrorBytes, 65));
  expect(child.kill).not.toHaveBeenCalled();
  child.stderr.write("!");
  expect(await outcome).toMatchObject({ reason: "stderr" });
  expect(child.kill).toHaveBeenCalledOnce();
});

it("keeps stage timings and a bounded, redacted stderr tail on a supervisor timeout", async () => {
  const { child, outcome } = owner();
  child.stderr.write("[dohc-com");
  await vi.advanceTimersByTimeAsync(10);
  child.stderr.write("piler] owner running\r\n");
  await vi.advanceTimersByTimeAsync(20);
  child.stderr.write(
    "[dohc-compiler] job assigned\n[dohc-compiler] admitted\n[dohc-compiler] worker spawned\n[dohc-compiler] worker ready\n",
  );
  child.stderr.write("private file contents and SECRET=value\n".repeat(150));
  child.stderr.write("ENOMEM: private source excerpt");
  await vi.advanceTimersByTimeAsync(970);
  const error = await outcome;
  expect(error).toMatchObject({ reason: "timeout", message: "Compiler timed out." });
  expect(error.details).toContain("Last stage: worker ready");
  expect(error.details).toContain(
    "owner running=10ms, job assigned=30ms, admitted=30ms, worker spawned=30ms, worker ready=30ms",
  );
  expect(error.details).toContain("elapsed=1000ms");
  expect(error.details).toContain("ENOMEM");
  expect(error.details).not.toMatch(/private|SECRET|value|worker\.mjs/);
  expect(Buffer.byteLength(error.details.split("stderr tail: ")[1])).toBeLessThanOrEqual(128);
  expect(child.kill).toHaveBeenCalledOnce();
  const [file, args, options] = spawn.mock.calls.at(-1) ?? [];
  expect(file).toBe(runtime.ownerExecutable);
  expect(args.slice(3)).toEqual([
    String(bounds.maxMemoryBytes),
    String(bounds.maxProcesses),
    String(bounds.timeoutMs),
    "0",
  ]);
  expect(
    Object.keys(options.env).every((name) =>
      ["SystemRoot", "WINDIR", "TEMP", "TMP"].includes(name),
    ),
  ).toBe(true);
});
