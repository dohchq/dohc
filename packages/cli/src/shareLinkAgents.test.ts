import { describe, expect, it, vi } from "vitest";
import { executeCli } from "./index";
import { CLI_PROTOCOL_VERSION, cliRequestSchema } from "./protocol";
import { parseCliArguments } from "./args";

const link = { shareId: "share", grantId: "grant" };
const agent = {
  connectionId: "connection",
  reportedName: "Claude",
  connectedAtMs: 0,
  lastActionAtMs: 1_000,
};
const run = (argv: string[], reply: unknown) => {
  const request = vi.fn(async () => reply);
  return { request, result: executeCli({ argv, cwd: "/workspace", env: {}, request }) };
};

describe("share agents", () => {
  it("sends only the link coordinates, the cursor, and the local cwd", async () => {
    const parsed = parseCliArguments(["share", "agents", "share", "grant"], {});
    expect(parsed).toMatchObject({ verb: "shareAgents", ...link });
    expect(parsed).not.toHaveProperty("cursor");
    const { request, result } = run(["share", "agents", "share", "grant", "--cursor", "next"], {
      agents: [],
      nextCursor: null,
    });
    expect((await result).exitCode).toBe(0);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        verb: "shareAgents",
        args: { ...link, cursor: "next", cwd: expect.any(String), actor: "human" },
      }),
    );
  });
  it.each(["workspaceId", "ownerUserId", "userId", "credentials", "relayUrl"])(
    "refuses caller-supplied %s at socket parsing",
    (key) => {
      expect(
        cliRequestSchema.safeParse({
          protocolVersion: CLI_PROTOCOL_VERSION,
          token: "a".repeat(64),
          verb: "shareAgents",
          args: { ...link, cwd: "/workspace", actor: "agent", [key]: "other" },
        }).success,
      ).toBe(false);
    },
  );
  it("prints a reported name as its code points when it could move, recolor, or reorder the terminal", async () => {
    const reportedName = '\u001b[31mEvil\nOwner\u202e\u2028"\\';
    const { stdout } = await run(["share", "agents", "share", "grant"], {
      agents: [{ ...agent, reportedName }],
      nextCursor: null,
    }).result;
    expect(stdout).toContain(
      String.raw`reported name "\u{1b}[31mEvil\u{a}Owner\u{202e}\u{2028}\"\\"`,
    );
    expect(stdout).not.toMatch(/[\u001b\u202e\u2028]/);
    expect(stdout.split("\n")).toHaveLength(2);
  });
  it("exits 1 with the desktop's refusal", async () => {
    const request = vi.fn(async () => {
      throw new Error("Open the owning workspace to list a link's agents.");
    });
    expect(
      await executeCli({
        argv: ["share", "agents", "share", "grant"],
        cwd: "/workspace",
        env: {},
        request,
      }),
    ).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "dohc: Open the owning workspace to list a link's agents.\n",
    });
  });
});

describe("share disconnect", () => {
  const input = { ...link, connectionId: "connection" };
  it.each(["workspaceId", "ownerUserId", "userId", "credentials", "relayUrl"])(
    "refuses caller-supplied %s at socket parsing",
    (key) => {
      expect(
        cliRequestSchema.safeParse({
          protocolVersion: CLI_PROTOCOL_VERSION,
          token: "a".repeat(64),
          verb: "shareDisconnect",
          args: { ...input, cwd: "/workspace", actor: "agent", [key]: "other" },
        }).success,
      ).toBe(false);
    },
  );
});
