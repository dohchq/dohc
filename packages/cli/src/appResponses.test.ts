import { expect, it } from "vitest";
import { OwnerAppResponsesRequest, OwnerAppResponsesResult } from "./appResponses";

it("bounds owner response selections and rejects extra authority fields", () => {
  expect(
    OwnerAppResponsesRequest.safeParse({
      action: "list",
      workspaceId: "w",
      grantId: "g",
      ownerUserId: "owner",
    }).success,
  ).toBe(false);
  expect(
    OwnerAppResponsesRequest.safeParse({
      action: "list",
      workspaceId: "w",
      grantId: "g",
      limit: 101,
    }).success,
  ).toBe(false);
  expect(
    OwnerAppResponsesResult.safeParse({
      action: "undo",
      items: [],
      nextCursor: null,
      acceptances: [],
    }).success,
  ).toBe(false);
});
