import { expect, it } from "vitest";
import { workspaceTarget } from "./workspaceTarget";

it("refuses a workspace id with other characters, too long or badly encoded", () => {
  for (const path of [
    "/s/workspace/owner/a%2Fb",
    "/s/workspace/owner/a%20b",
    `/s/workspace/owner/${"a".repeat(257)}`,
    "/s/workspace/owner/%E0%A4%A",
    "/s/workspace/owner/a/b",
    "/s/workspace/",
  ])
    expect(workspaceTarget(path), path).toBeNull();
  expect(workspaceTarget(`/s/workspace/owner/${"a".repeat(256)}`)).not.toBeNull();
});
