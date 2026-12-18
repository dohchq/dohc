import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { executeCli } from "./index";
import { CLI_PROTOCOL_VERSION } from "./protocol";

describe("document commands", () => {
  it.each(["", "# Live text", "# Live text\n\n"])(
    "reads current Markdown byte for byte: %j",
    async (markdown) => {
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
    },
  );

  it.each([false, true])("edits through the socket with stdin=%s", async (stdin) => {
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
        ...(stdin ? ["-"] : ["--text", "--json\n"]),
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
    expect(readStdin).toHaveBeenCalledTimes(stdin ? 1 : 0);
  });

  it.each(["read", "edit", "create"])(
    "reports %s refusals with exit 1, including JSON mode",
    async (verb) => {
      const reason = "Document changed; read it again.";
      for (const json of [false, true]) {
        const result = await executeCli({
          argv: [
            "document",
            verb,
            "plan.md",
            ...(verb === "read" ? [] : ["--text", "x"]),
            ...(json ? ["--json"] : []),
          ],
          request: async () => ({ ok: false, reason }),
        });
        expect(result).toEqual({
          exitCode: 1,
          stdout: json
            ? `${JSON.stringify({ schemaVersion: 3, ok: false, reason }, null, 2)}\n`
            : "",
          stderr: json ? "" : `dohc: ${reason}\n`,
        });
      }
    },
  );

  it.each(["edit", "create"])("bounds %s stdin by UTF-8 bytes before sending", async (verb) => {
    const request = vi.fn();
    const result = await executeCli({
      argv: ["document", verb, "a.md", "-"],
      request,
      readStdin: async () => "界".repeat(90_000),
    });
    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: document text is at most 256 KiB as UTF-8\n",
    });
    expect(request).not.toHaveBeenCalled();
  });
});
