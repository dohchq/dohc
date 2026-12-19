import { expect, it, vi } from "vitest";
import { executeCli } from "./index";
import { CLI_PROTOCOL_VERSION, cliRequestSchema } from "./protocol";
import { parseCliArguments } from "./args";

const share = (...args: string[]) => parseCliArguments(["share", ...args], {});

it("shares at view with no lists by default", () => {
  expect(share("canvas", "Shop", "--to", "sam@example.com")).toMatchObject({
    verb: "shareCanvas",
    canvas: "Shop",
    to: "sam@example.com",
    level: "view",
  });
  expect(share("canvas", "Shop", "--to", "sam@example.com")).not.toHaveProperty("lists");
});

it("takes each --list with or without its operations", () => {
  expect(
    share(
      "canvas",
      "canvas-1",
      "--to",
      "sam@example.com",
      "--level",
      "edit",
      "--list",
      "stock",
      "--list",
      "orders=list_orders,add_order",
    ),
  ).toMatchObject({
    level: "edit",
    lists: [
      { datasetId: "stock" },
      { datasetId: "orders", operationIds: ["list_orders", "add_order"] },
    ],
  });
});

it.each([
  [
    ["canvas", "Shop", "--to", "sam@example.com", "--level", "owner"],
    "Choose view, comment, or edit.",
  ],
  [["canvas", "Shop"], "Provide the person's email with --to."],
  [["canvas", "--to", "sam@example.com"], "Provide a canvas."],
  [["canvas", "Shop", "--to", "sam@example.com", "--list", "orders="], "Give each --list"],
  [["level", "share", "grant", "owner"], "Choose view, comment, or edit."],
  [["level", "share"], "Provide a share id and grant id."],
  [["end", "share"], "Provide a share id and grant id."],
])("refuses share %j", (args, message) => {
  expect(() => share(...args)).toThrow(message);
});

it("sends level and end with only the grant and level", async () => {
  const request = vi.fn(async () => ({ grantId: "grant", access: "comment", status: "active" }));
  const result = await executeCli({
    argv: ["share", "level", "share", "grant", "comment"],
    cwd: "/workspace",
    env: {},
    request,
  });
  expect(result.stdout).toContain("Grant grant is now comment.");
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({
      verb: "shareLevel",
      args: {
        shareId: "share",
        grantId: "grant",
        level: "comment",
        cwd: expect.any(String),
        actor: "human",
      },
    }),
  );
  const ended = await executeCli({
    argv: ["share", "end", "share", "grant"],
    cwd: "/workspace",
    env: {},
    request: async () => ({ grantId: "grant", access: "view", status: "revoked" }),
  });
  expect(ended.stdout).toContain("Ended grant grant.");
});

it("prints the share, grant and invite link", async () => {
  const result = await executeCli({
    argv: ["share", "canvas", "Shop", "--to", "sam@example.com"],
    cwd: "/workspace",
    env: {},
    request: async () => ({
      shareId: "share",
      grantId: "grant",
      access: "view",
      browserInvitationUrl: "https://share.test/i/grant",
    }),
  });
  expect(result.stdout).toBe(
    "Shared at view. Share share, grant grant.\nInvite link: https://share.test/i/grant\n",
  );
});

it.each(["canvasFolder", "channelWireId", "subjectName", "workspaceId", "recipientUserId"])(
  "refuses caller-supplied %s at socket parsing",
  (key) => {
    expect(
      cliRequestSchema.safeParse({
        protocolVersion: CLI_PROTOCOL_VERSION,
        token: "a".repeat(64),
        verb: "shareCanvas",
        args: { canvas: "Shop", to: "sam@example.com", cwd: "/w", actor: "agent", [key]: "x" },
      }).success,
    ).toBe(false);
  },
);
