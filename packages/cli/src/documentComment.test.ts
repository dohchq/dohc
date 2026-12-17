import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { executeCli } from "./index";
import {
  CHAT_MESSAGE_TOO_LONG,
  MAX_CHAT_MESSAGE_BODY_BYTES,
} from "@dohc/workspace-contracts/chat-message-body";
import { CLI_PROTOCOL_VERSION } from "./protocol";
import * as stdin from "./stdin";

const started = {
  ok: true,
  path: "notes/plan.md",
  threadId: "thread-file",
  messageId: "message-first",
  warning: "Check the chat.",
};
const base = ["document", "comment", "plan.md", "--title", "Budget"];

describe("document comment", () => {
  it.each([false, true])("dispatches the first message with stdin=%s", async (stdin) => {
    const request = vi.fn(async () => started);
    const readStdin = vi.fn(async () => "First message\n");
    const result = await executeCli({
      argv: [
        ...base,
        ...(stdin ? ["-"] : ["--text", "First message\n"]),
        "--agent",
        "local-agent",
        "--request-id",
        "retry-1",
        "--json",
      ],
      cwd: "/workspace/notes",
      env: { DOHC_RUN_ID: "run-env" },
      request,
      readStdin,
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ schemaVersion: 3, ...started });
    expect(request).toHaveBeenCalledWith({
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "fileChatStart",
      args: {
        cwd: resolve("/workspace/notes"),
        actor: "agent",
        path: "plan.md",
        title: "Budget",
        body: "First message\n",
        agent: "local-agent",
        requestId: "retry-1",
        runId: "run-env",
      },
    });
    expect(readStdin).toHaveBeenCalledTimes(stdin ? 1 : 0);
  });

  it.each([
    [],
    ["plan.md"],
    ["plan.md", "--title", "Budget"],
    ["plan.md", "--text", "Message"],
    ["plan.md", "--title", "", "--text", "Message"],
    ["plan.md", "--title", " ", "--text", "Message"],
    ["plan.md", "--title", "x".repeat(201), "--text", "Message"],
    ["plan.md", "--title", "Budget", "--text", ""],
    ["plan.md", "--title", "Budget", "--text", " \n"],
    ["plan.md", "--title", "Budget", "-", "--text", "Message"],
    ["plan.md", "--title", "Budget", "Message"],
    ["plan.md", "--title", "Budget", "-", "extra"],
    ["plan.md", "--title", "Budget", "--text", "Message", "--agent", "invalid/name"],
    ["plan.md", "--title", "Budget", "--text", "Message", "--request-id", ""],
    ["plan.md", "--title", "Budget", "--text", "Message", "--run-id", ""],
  ])("refuses missing or invalid input %j before dispatch", async (...input) => {
    const request = vi.fn();
    const result = await executeCli({ argv: ["document", "comment", ...input], request });
    expect(result.exitCode).toBe(1);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([false, true])("reports refusal with exit 1 in JSON mode=%s", async (json) => {
    expect(
      await executeCli({
        argv: [...base, "--text", "Message", ...(json ? ["--json"] : [])],
        request: async () => ({ ok: false, reason: "File access denied." }),
      }),
    ).toEqual({
      exitCode: 1,
      stdout: json
        ? `${JSON.stringify({ schemaVersion: 3, ok: false, reason: "File access denied." }, null, 2)}\n`
        : "",
      stderr: json ? "" : "dohc: File access denied.\n",
    });
  });

  it.each([false, true])(
    "refuses oversized UTF-8 bodies before dispatch with stdin=%s",
    async (fromStdin) => {
      for (const body of ["a".repeat(MAX_CHAT_MESSAGE_BODY_BYTES + 1), "界".repeat(21_846)]) {
        const request = vi.fn();
        expect(
          await executeCli({
            argv: [...base, ...(fromStdin ? ["-"] : ["--text", body])],
            request,
            readStdin: async () => body,
          }),
        ).toEqual({ exitCode: 1, stdout: "", stderr: `dohc: ${CHAT_MESSAGE_TOO_LONG}\n` });
        expect(request).not.toHaveBeenCalled();
      }
    },
  );

  it("stops reading a comment pipe as soon as it exceeds the limit", async () => {
    let chunksRead = 0;
    let closed = false;
    async function* pipe() {
      try {
        chunksRead += 1;
        yield Buffer.alloc(MAX_CHAT_MESSAGE_BODY_BYTES, "a");
        chunksRead += 1;
        yield Buffer.from("界");
        chunksRead += 1;
        throw new Error("The remaining pipe must not be read.");
      } finally {
        closed = true;
      }
    }
    const readStdinText = stdin.readStdinText;
    const spy = vi
      .spyOn(stdin, "readStdinText")
      .mockImplementation((_stream, limit) => readStdinText(pipe(), limit));
    const request = vi.fn();
    try {
      expect(await executeCli({ argv: [...base, "-"], request })).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: `dohc: ${CHAT_MESSAGE_TOO_LONG}\n`,
      });
      expect(spy).toHaveBeenCalledWith(process.stdin, {
        bytes: MAX_CHAT_MESSAGE_BODY_BYTES,
        message: CHAT_MESSAGE_TOO_LONG,
      });
      expect(chunksRead).toBe(2);
      expect(closed).toBe(true);
      expect(request).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
