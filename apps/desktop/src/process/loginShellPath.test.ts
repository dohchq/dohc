import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  adoptLoginShellPath,
  loginShellEnvironment,
  parseShellPath,
  readLoginShellPath,
  registeredLoginShell,
  type ShellProcess,
} from "./loginShellPath";

const LAUNCHD_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const SHELLS = "# List of acceptable shells\n/bin/bash\n/bin/zsh\n";

describe("parseShellPath", () => {
  it("reads only what sits between the markers, and only absolute entries", () => {
    expect(
      parseShellPath(
        "Welcome: /fake/bin\nMARK/opt/homebrew/bin:relative/bin::/usr/bin\nMARKbye",
        "MARK",
      ),
    ).toEqual(["/opt/homebrew/bin", "/usr/bin"]);
  });
});

describe("registeredLoginShell", () => {
  it("accepts only an absolute shell /etc/shells lists", () => {
    expect(registeredLoginShell("/bin/zsh", SHELLS)).toBe("/bin/zsh");
    expect(registeredLoginShell("/tmp/evil-shell", SHELLS)).toBeNull();
    expect(registeredLoginShell("zsh", "zsh\n")).toBeNull();
    expect(registeredLoginShell(null, SHELLS)).toBeNull();
    expect(registeredLoginShell("# List of acceptable shells", SHELLS)).toBeNull();
  });
});

describe("loginShellEnvironment", () => {
  it("passes the account's home and shell, a few facts, and nothing that steers the shell", () => {
    expect(
      loginShellEnvironment(
        {
          HOME: "/tmp/elsewhere",
          USER: "sam",
          LOGNAME: "sam",
          TMPDIR: "/var/folders/x/T/",
          LANG: "en_US.UTF-8",
          PATH: LAUNCHD_PATH,
          SHELL: "/tmp/other",
          BASH_ENV: "/tmp/payload",
          ZDOTDIR: "/tmp/z",
          ENV: "/tmp/e",
          NODE_OPTIONS: "--require /tmp/x.js",
          TERM: "xterm",
        },
        { shell: "/bin/zsh", homedir: "/Users/sam" },
      ),
    ).toEqual({
      HOME: "/Users/sam",
      USER: "sam",
      LOGNAME: "sam",
      TMPDIR: "/var/folders/x/T/",
      LANG: "en_US.UTF-8",
      SHELL: "/bin/zsh",
      TERM: "dumb",
    });
  });
});

describe("adoptLoginShellPath", () => {
  it("keeps the PATH when the shell is unlisted, unreadable, or gives none", async () => {
    const read = vi.fn(async () => ["/opt/homebrew/bin"]);
    const env: NodeJS.ProcessEnv = { PATH: LAUNCHD_PATH };
    const account = () => ({ shell: "/bin/zsh", homedir: "/Users/sam" });
    await adoptLoginShellPath(env, {
      account: () => ({ shell: "/tmp/evil-shell", homedir: "/Users/sam" }),
      readShells: () => SHELLS,
      read,
    });
    await adoptLoginShellPath(env, {
      account,
      readShells: () => {
        throw new Error("EACCES");
      },
      read,
    });
    await adoptLoginShellPath(env, {
      account: () => {
        throw new Error("no passwd entry");
      },
      readShells: () => SHELLS,
      read,
    });
    expect(read).not.toHaveBeenCalled();
    await adoptLoginShellPath(env, { account, readShells: () => SHELLS, read: async () => null });
    await adoptLoginShellPath(env, {
      account,
      readShells: () => SHELLS,
      read: async () => {
        throw new Error("spawn EACCES");
      },
    });
    expect(env.PATH).toBe(LAUNCHD_PATH);
  });
});

function fakeShell() {
  const events = new EventEmitter();
  const stdout = new PassThrough();
  const shell = {
    pid: 4242,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdout,
    on: (event: "error" | "close", listener: () => void) => events.on(event, listener),
    print: (text: string) => stdout.write(text),
  };
  return shell;
}

function readFake(shell: ReturnType<typeof fakeShell>, timeoutMs: number) {
  const kill = vi.fn((_pid: number, _signal: NodeJS.Signals) => undefined);
  const read = readLoginShellPath({
    shell: "/bin/zsh",
    env: {},
    timeoutMs,
    kill,
    spawn: (): ShellProcess => shell,
  });
  return { read, kill };
}

describe("readLoginShellPath cleanup", () => {
  it("kills a shell still running at the deadline, and reads nothing after", async () => {
    vi.useFakeTimers();
    try {
      const shell = fakeShell();
      const f = readFake(shell, 1_000);
      shell.print("Last login: today\n");
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(f.read).resolves.toBeNull();
      expect(f.kill.mock.calls).toEqual([[-4242, "SIGKILL"]]);
      expect(shell.stdout.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
