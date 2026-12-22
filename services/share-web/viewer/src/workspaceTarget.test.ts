import { expect, it } from "vitest";
import { ownerCanvasPath, ownerFilePath, workspaceTarget } from "./workspaceTarget";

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

it("opens an owner's canvas or file from the address, and reads any other canvas name as the last one used", () => {
  const open = (address: string) => {
    const url = new URL(address, "https://share.test");
    return workspaceTarget(url.pathname, url.search);
  };
  const id = "7d0f3c1e-52c4-4f0b-9a3e-1f2b3c4d5e6f",
    home = { kind: "owner", workspaceId: "home:1" };
  expect(open(ownerCanvasPath("home:1", id))).toEqual({ ...home, canvas: id });
  expect(open(ownerCanvasPath("home:1"))).toEqual({ ...home, canvas: "" });
  expect(open("/s/workspace/owner/home:1?canvas=../secrets")).toEqual({ ...home, canvas: "" });
  expect(open(ownerFilePath("home:1", "Trip & more/plan #1.md"))).toEqual({
    ...home,
    file: "Trip & more/plan #1.md",
  });
  expect(open("/s/workspace/owner/home:1")).toEqual(home);
  // A member's page has no canvas to open.
  expect(open(`/s/workspace/grant-1?canvas=${id}`)).toEqual({ kind: "member", grantId: "grant-1" });
});
