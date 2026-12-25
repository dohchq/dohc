import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { executeCli } from "./index";
import type { CliRequestWithoutToken } from "./protocol";
import { readPassword } from "./stdin";

const server = "https://dohc.example.test";
const PASSWORD = "correct horse battery";
const previewToken = "expiry.digest.signature";
const deleteArgv = ["account", "delete", "--server", server, "--preview-token", previewToken];

function expectNoPassword(result: { stdout: string; stderr: string }) {
  expect(result.stdout).not.toContain(PASSWORD);
  expect(result.stderr).not.toContain(PASSWORD);
}

describe("dohc account delete", () => {
  it("sends the password it read, never from argv, and never prints it", async () => {
    const request = vi.fn(async (_request: CliRequestWithoutToken) => ({
      ok: true,
      finished: true,
      email: "ice@dohc.dev",
      server,
      disconnectError: null,
    }));
    const readPasswordInput = vi.fn(async () => PASSWORD);
    const result = await executeCli({
      argv: deleteArgv,
      env: {},
      request,
      readPassword: readPasswordInput,
    });

    expect(readPasswordInput).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        verb: "accountDelete",
        args: expect.objectContaining({
          server,
          previewToken,
          password: PASSWORD,
        }),
      }),
    );
    expect(deleteArgv.join(" ")).not.toContain(PASSWORD);
    expect(result).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: `Deleted ice@dohc.dev on ${server}. The dohc app disconnected from this server. Workspaces on this computer stay.\n`,
    });
  });

  it("refuses --password before reading a password or calling the app", async () => {
    const argv = [
      "account",
      "delete",
      "--server",
      server,
      "--preview-token",
      "token",
      "--password",
      PASSWORD,
    ];
    const message =
      "account delete takes only --server and --preview-token; dohc reads the password from stdin or asks for it";
    const request = vi.fn(async () => ({}));
    const readPasswordInput = vi.fn(async () => PASSWORD);
    const result = await executeCli({ argv, env: {}, request, readPassword: readPasswordInput });
    expect(result).toEqual({ exitCode: 1, stdout: "", stderr: `dohc: ${message}\n` });
    expectNoPassword(result);
    expect(readPasswordInput).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });
});

class FakeTerminal extends EventEmitter {
  isTTY = true;
  raw: boolean[] = [];
  setRawMode(mode: boolean) {
    this.raw.push(mode);
    return this;
  }
  setEncoding() {
    return this;
  }
  resume() {
    return this;
  }
  pause() {
    return this;
  }
}

function sink() {
  let written = "";
  const stream = new Writable({
    write(chunk, _encoding, done) {
      written += String(chunk);
      done();
    },
  });
  return { stream, written: () => written };
}

describe("readPassword", () => {
  it("asks on a terminal without echoing, and handles backspace", async () => {
    const terminal = new FakeTerminal();
    const prompt = sink();
    const read = readPassword(terminal as unknown as NodeJS.ReadStream, prompt.stream);
    terminal.emit("data", "secrex");
    terminal.emit("data", "\u007ft\r");
    expect(await read).toBe("secret");
    expect(prompt.written()).toBe("Server account password: \n");
    expect(terminal.raw).toEqual([true, false]);
  });
});
