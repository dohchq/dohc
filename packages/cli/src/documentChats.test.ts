import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { executeCli } from "./index";
import { CLI_PROTOCOL_VERSION } from "./protocol";

const listed = {
  ok: true,
  path: "notes/plan.md",
  fileObjectId: "object-plan",
  threads: [
    {
      id: "thread-review",
      title: "Review",
      createdAtMs: 1,
      updatedAtMs: 2,
      linkedPathHint: "old-plan.md",
      quote: "ship on Friday",
      resolved: true,
    },
  ],
};

describe("document chats", () => {
  it("dispatches the file-chat read and preserves every result field", async () => {
    const request = vi.fn(async () => listed);
    const result = await executeCli({
      argv: ["document", "chats", "plan.md", "--json"],
      cwd: "/workspace/notes",
      env: {},
      request,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ schemaVersion: 3, ...listed });
    expect(request).toHaveBeenCalledExactlyOnceWith({
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "fileChats",
      args: { cwd: resolve("/workspace/notes"), actor: "agent", path: "plan.md" },
    });
  });

  it.each([false, true])("reports a desktop refusal with JSON=%s", async (json) => {
    expect(
      await executeCli({
        argv: ["document", "chats", "plan.md", ...(json ? ["--json"] : [])],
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
});
