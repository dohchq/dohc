import { execFile, spawn, type ChildProcess } from "node:child_process";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import {
  prepareDeviceHostCredentialFile,
  readDeviceHostCredentialFile,
} from "./deviceHostCredentialFile.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const exec = promisify(execFile),
  system32 = join(process.env.SystemRoot ?? "C:/Windows", "System32");
const icacls = (...args: string[]) =>
  exec(join(system32, "icacls.exe"), args, { windowsHide: true });
const epoch = parseHostEpoch(1),
  everyone = "*S-1-1-0";
const launched = () => vi.mocked(spawn).mock.results.map((result) => result.value as ChildProcess);
let root: string;

// Foreign-owner refusal is not covered here: assigning another owner needs privileges these runs lack.
describe.skipIf(process.platform !== "win32")("Windows credential ACL checks", () => {
  beforeEach(async () => {
    const scratch = fileURLToPath(new URL("../.output/", import.meta.url));
    await actual.mkdir(scratch, { recursive: true });
    root = await actual.mkdtemp(join(scratch, "credential-acl-"));
    vi.mocked(spawn).mockClear();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(open).mockReset();
    if (!root) return;
    await icacls(root, "/reset", "/T", "/C", "/Q");
    await actual.rm(root, { recursive: true, force: true });
  });

  async function provisioned() {
    const directory = join(root, "private"),
      file = join(directory, "device-host-credential.json");
    const credential = await prepareDeviceHostCredentialFile(directory, "host", epoch);
    vi.mocked(spawn).mockClear();
    return { directory, file, credential, bytes: await actual.readFile(file) };
  }

  it("refuses a temporary file widened before its first check without publishing it", async () => {
    const directory = join(root, "private"),
      file = join(directory, "device-host-credential.json");
    vi.mocked(open).mockImplementation(async (...args) => {
      const handle = await actual.open(...args);
      if (args[1] === "wx") await icacls(String(args[0]), "/grant", `${everyone}:R`);
      return handle;
    });
    await expect(prepareDeviceHostCredentialFile(directory, "host", epoch)).rejects.toThrow(
      "Unexpected access rule",
    );
    await expect(actual.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await actual.readdir(directory)).toEqual([]);
    expect(launched().map((child) => child.exitCode)).toEqual([1]);
  });

  it("refuses a credential file that grants another SID access after a successful operation", async () => {
    const { directory, file, bytes } = await provisioned();
    await icacls(file, "/grant", `${everyone}:R`);
    await expect(readDeviceHostCredentialFile(directory)).rejects.toThrow("Unexpected access rule");
    await expect(prepareDeviceHostCredentialFile(directory, "host", epoch)).rejects.toThrow(
      "Unexpected access rule",
    );
    expect(launched().map((child) => child.exitCode)).toEqual([1, 1]);
    await icacls(file, "/reset");
    expect(await actual.readFile(file)).toEqual(bytes);
  });
});
