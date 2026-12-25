import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { executeCli } from "./index";
import { CLI_PROTOCOL_VERSION } from "./protocol";

describe("document commands", () => {
  it("reads current Markdown byte for byte", async () => {
    const markdown = "# Live text\n\n";
    const request = vi.fn(async () => ({ ok: true, path: "notes/plan.md", markdown }));
    expect(
      await executeCli({
        argv: ["document", "read", "plan.md"],
        cwd: "/workspace/notes",
        request,
      }),
    ).toEqual({ exitCode: 0, stdout: markdown, stderr: "" });
    expect(request).toHaveBeenCalledWith({
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "documentRead",
      args: { cwd: resolve("/workspace/notes"), actor: "agent", path: "plan.md" },
    });
  });

  it("edits through the socket with text from stdin", async () => {
    const request = vi.fn(async () => ({
      ok: true,
      path: "plan.md",
      changed: true,
      warning: "Read the document to check.",
    }));
    const readStdin = vi.fn(async () => "--json\n");
    const result = await executeCli({
      argv: [
        "document",
        "edit",
        "plan.md",
        "--find",
        "Draft",
        "--request-id",
        "edit-1",
        "--agent",
        "local-agent",
        "-",
        "--json",
      ],
      cwd: "/workspace",
      request,
      readStdin,
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      schemaVersion: 3,
      ok: true,
      path: "plan.md",
      changed: true,
      warning: "Read the document to check.",
    });
    expect(request).toHaveBeenCalledWith({
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "documentEdit",
      args: {
        cwd: resolve("/workspace"),
        actor: "agent",
        path: "plan.md",
        find: "Draft",
        replacement: "--json\n",
        requestId: "edit-1",
        agent: "local-agent",
      },
    });
    expect(readStdin).toHaveBeenCalledTimes(1);
  });
});
