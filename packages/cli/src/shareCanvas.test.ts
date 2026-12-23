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

it("takes each --collection as a list's folder", () => {
  const canvas = ["canvas", "Shop", "--to", "sam@example.com"];
  expect(share(...canvas, "--collection", "Work/Leads", "--collection", "Contacts")).toMatchObject({
    collections: ["Work/Leads", "Contacts"],
  });
  expect(share(...canvas)).not.toHaveProperty("collections");
  expect(() => share(...canvas, "--collection", "")).toThrow();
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
  const end = vi.fn(async () => ({ grantId: "grant", access: "view", status: "revoked" }));
  const ended = await executeCli({
    argv: ["share", "end", "share", "grant"],
    cwd: "/workspace",
    env: {},
    request: end,
  });
  expect(ended.stdout).toBe("Ended grant grant. To give access back, share again.\n");
  expect(end).toHaveBeenCalledWith(
    expect.objectContaining({
      verb: "shareEnd",
      args: { shareId: "share", grantId: "grant", cwd: expect.any(String), actor: "human" },
    }),
  );
});

const shared = {
  canvas: { folder: "canvas-1", title: "Shop" },
  shareId: "share",
  grantId: "grant",
  access: "edit",
  shareCode: "dohc-share:share:https://relay.test",
  browserInvitationUrl: "https://share.test/s/edit/grant",
};
const shareShop = (reply: object, json = false) =>
  executeCli({
    argv: ["share", "canvas", "Shop", "--to", "sam@example.com", ...(json ? ["--json"] : [])],
    cwd: "/workspace",
    env: {},
    request: async () => ({ ...shared, ...reply }),
  });

it.each([
  [{ invitationEmail: "sent" }, "Emailed the invitation."],
  [
    { invitationEmail: "limit", invitationEmailLimit: { limit: 20, windowHours: 24, sent: 20 } },
    "No email sent: 20 of 20 invitation emails used in the last 24 hours. Send them the share code.",
  ],
  [{ invitationEmail: "failed" }, "dohc could not send the email. Send them the share code."],
  [{ invitationEmail: "unavailable" }, "No email sent. Send them the share code."],
])(
  "prints the canvas, the share, the email (%j), the share code, then the browser link",
  async (reply, email) => {
    expect((await shareShop(reply)).stdout).toBe(
      `Shared Shop (canvas-1) at edit. Share share, grant grant.\n${email}\nShare code (opens it in dohc): dohc-share:share:https://relay.test\nBrowser link (files only): https://share.test/s/edit/grant\n`,
    );
  },
);

it("prints only the share code below edit, where there is no browser link", async () => {
  const { stdout } = await shareShop({
    access: "view",
    browserInvitationUrl: undefined,
    invitationEmail: "unavailable",
  });
  expect(stdout).toBe(
    "Shared Shop (canvas-1) at view. Share share, grant grant.\nNo email sent. Send them the share code.\nShare code (opens it in dohc): dohc-share:share:https://relay.test\n",
  );
});

it.each([
  [
    {
      pausedWebhooks: [
        { name: "Orders", collectionPath: "canvas-1/orders" },
        { name: "Refunds", collectionPath: "canvas-1/refunds" },
      ],
    },
    'This share pauses the incoming webhooks "Orders" in canvas-1/orders and "Refunds" in canvas-1/refunds once they accept, because incoming webhooks run only in private Collections.',
  ],
  [
    { webhooksUnchecked: true },
    "dohc could not check this server's incoming webhooks, so this share may pause ones on lists it shares.",
  ],
])("says which incoming webhooks the share pauses (%j)", async (reply, words) => {
  const { stdout } = await shareShop({ invitationEmail: "sent", ...reply });
  expect(stdout.split("\n")[2]).toBe(words);
  expect(JSON.parse((await shareShop(reply, true)).stdout)).toMatchObject(reply);
});

it("keeps the invitation email's status in JSON", async () => {
  const reply = {
    invitationEmail: "limit",
    invitationEmailLimit: { limit: 20, windowHours: 24, sent: 20 },
  };
  expect(JSON.parse((await shareShop(reply, true)).stdout)).toMatchObject(reply);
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

it("says how many records each included list of files brought", async () => {
  const { stdout } = await shareShop({
    collections: [
      { path: "Work/Leads", records: 12 },
      { path: "Contacts", records: 1 },
    ],
  });
  expect(stdout).toContain("Included Work/Leads: 12 records now, and any added later.\n");
  expect(stdout).toContain("Included Contacts: 1 record now, and any added later.\n");
});
