import { expect, it } from "vitest";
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

it("refuses caller-supplied recipientUserId at socket parsing", () => {
  expect(
    cliRequestSchema.safeParse({
      protocolVersion: CLI_PROTOCOL_VERSION,
      token: "a".repeat(64),
      verb: "shareCanvas",
      args: {
        canvas: "Shop",
        to: "sam@example.com",
        cwd: "/w",
        actor: "agent",
        recipientUserId: "x",
      },
    }).success,
  ).toBe(false);
});
