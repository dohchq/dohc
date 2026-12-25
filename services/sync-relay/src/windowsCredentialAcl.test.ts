import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import { prepareDeviceHostCredentialFile } from "./deviceHostCredentialFile.js";
import { openWindowsCredentialAcl } from "./windowsCredentialAcl.js";

// These tests cover the child lifecycle only. Real ACL refusals are proved in deviceHostCredentialFile.windows.test.ts.
vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

class FakeOutput extends EventEmitter {
  destroyed = false;
  destroy() {
    this.destroyed = true;
    return this;
  }
  // Node destroys a pipe socket with its read error, then emits that error.
  fail(error: Error) {
    this.destroy();
    process.nextTick(() => this.emit("error", error));
  }
}

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new FakeOutput();
  readonly stderr = new FakeOutput();
  readonly requests: string[] = [];
  readonly unref = vi.fn();
  exited = false;
  closeEmitted = false;
  readonly kill = vi.fn(() => {
    if (this.exited) return false;
    this.exit(null);
    return true;
  });
  private buffered = "";
  private arrived: (() => void) | undefined;

  constructor() {
    super();
    let unready = true;
    this.stdin.on("data", (chunk: Buffer) => {
      if (unready) {
        unready = false;
        this.reply("ready\r\n");
      }
      const lines = (this.buffered + chunk.toString("utf8")).split("\n");
      this.buffered = lines.pop()!;
      this.requests.push(...lines);
      this.arrived?.();
    });
  }

  async request(index: number): Promise<string[]> {
    while (this.requests.length <= index)
      await new Promise<void>((resolve) => {
        this.arrived = resolve;
      });
    return this.requests[index]!.split(" ");
  }

  reply(text: string): void {
    if (!this.stdout.destroyed) this.stdout.emit("data", Buffer.from(text, "latin1"));
  }

  exit(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    process.nextTick(() => {
      this.closeEmitted = true;
      this.emit("close", code);
    });
  }
}

let children: FakeChild[];
const fakeChild = () => {
  const child = new FakeChild();
  children.push(child);
  return child as unknown as ChildProcess;
};

beforeEach(() => {
  children = [];
  vi.mocked(spawn).mockImplementation(() => fakeChild());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(spawn).mockReset();
});

it("refuses when PowerShell refuses a check and does not restart for the operation", async () => {
  const acl = openWindowsCredentialAcl("check");
  const check = acl.check("C:\\private", true, false, false);
  const child = children[0]!;
  await child.request(0);
  child.stderr.emit("data", Buffer.from("Unexpected access rule"));
  child.exit(1);
  await expect(check).rejects.toThrow("Unexpected access rule");
  await expect(acl.check("C:\\private\\file", false, false, true)).rejects.toThrow(
    "Unexpected access rule",
  );
  expect(spawn).toHaveBeenCalledOnce();
  await acl.close();
});

it.each([["oversized output", "o".repeat(1024 * 1024)]])(
  "refuses %s and stops only this operation's child",
  async (_, response) => {
    const other = openWindowsCredentialAcl("check"),
      acl = openWindowsCredentialAcl("check");
    const kept = other.check("C:\\other", true, false, false);
    await children[0]!.request(0);
    children[0]!.reply("ok 1\r\n");
    await kept;
    const check = acl.check("C:\\private", true, false, false);
    const child = children[1]!;
    await child.request(0);
    child.reply(response);
    await expect(check).rejects.toThrow("Unexpected credential ACL response.");
    expect(child.closeEmitted).toBe(true);
    expect(child.kill).toHaveReturnedWith(true);
    expect(children[0]!.kill).not.toHaveBeenCalled();
    await other.close();
  },
);

it("refuses when PowerShell cannot start", async () => {
  vi.mocked(spawn).mockImplementationOnce(() => {
    const child = fakeChild() as unknown as FakeChild;
    process.nextTick(() => {
      child.emit(
        "error",
        Object.assign(new Error("spawn powershell.exe ENOENT"), { code: "ENOENT" }),
      );
      child.exit(-4058);
    });
    return child as unknown as ChildProcess;
  });
  const missing = openWindowsCredentialAcl("check");
  await expect(missing.check("C:\\private", true, false, false)).rejects.toThrow("ENOENT");
  await missing.close();

  vi.mocked(spawn).mockImplementationOnce(() => {
    throw new Error("spawn EINVAL");
  });
  const invalid = openWindowsCredentialAcl("check");
  await expect(invalid.check("C:\\private", true, false, false)).rejects.toThrow("spawn EINVAL");
  await invalid.close();
});

it("removes the temporary credential when stdout fails during its check", async () => {
  const scratch = fileURLToPath(new URL("../.output/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, "credential-acl-"));
  try {
    const directory = join(root, "private");
    let started!: (child: FakeChild) => void;
    const spawned = new Promise<FakeChild>((resolve) => {
      started = resolve;
    });
    vi.mocked(spawn).mockImplementationOnce(() => {
      const child = new FakeChild();
      started(child);
      return child as unknown as ChildProcess;
    });
    vi.stubGlobal("process", { ...process, platform: "win32" });
    const operation = prepareDeviceHostCredentialFile(directory, "host", parseHostEpoch(1));
    const child = await spawned;
    expect((await child.request(0)).slice(0, 3)).toEqual(["1", "1", "1"]);
    child.reply("ok 1\r\n");
    const [, create, isDirectory, encoded] = await child.request(1);
    expect([create, isDirectory]).toEqual(["0", "0"]);
    expect(Buffer.from(encoded!, "base64").toString("utf8")).toMatch(
      /\.device-host-credential-[^\\/]+\.tmp$/,
    );
    const failure = Object.assign(new Error("read ECONNRESET"), {
      code: "ECONNRESET",
      syscall: "read",
    });
    child.stdout.fail(failure);
    await expect(operation).rejects.toBe(failure);
    expect(await readdir(directory)).toEqual([]);
    expect(child.closeEmitted).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  }
});
