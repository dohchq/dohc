import { mkdir, symlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import { copiesFolderOf, fitsToolRules, newCopyFolder } from "./privateCopyFolder";
import { createTestScratch } from "./testTemp";

it("gives each workspace its own folder, by a name no agent tool reads as a pattern", async () => {
  const home = await createTestScratch("dohc-copies-");
  const shop = await copiesFolderOf(home, { workspaceId: "one", name: "Shop *(new)* [ä],{b}" });
  expect(basename(shop)).toMatch(/^Shop new ä b-[0-9a-f]{20}$/u);
  expect(await copiesFolderOf(home, { workspaceId: "two", name: "Shop *(new)* [ä],{b}" })).not.toBe(
    shop,
  );
  // Renamed, a workspace keeps the folder its copies are in.
  await mkdir(shop);
  expect(await copiesFolderOf(home, { workspaceId: "one", name: "Store" })).toBe(shop);
  expect(await newCopyFolder(shop, "a?*")).toBe(join(shop, "a"));
  expect(await newCopyFolder(shop, "***")).toBeNull();
});

it("makes a copy only where nothing is, not where a link leads", async () => {
  const home = await createTestScratch("dohc-copies-");
  const shop = await copiesFolderOf(home, { workspaceId: "one", name: "Shop" });
  await mkdir(shop);
  // A run can write in this folder, so it can leave a link to a place it can't.
  await symlink(join(home, "gone"), join(shop, "work"), "junction");
  expect(await newCopyFolder(shop, "work")).toBe(join(shop, "work 2"));
});

it("knows a folder every agent tool's rules read as it is", () => {
  const [plain, pattern] =
    process.platform === "win32"
      ? ["C:\\Users\\Sam Lee\\dohc-copies\\Shop-1", "\\\\server\\Sam\\dohc-copies\\Shop-1"]
      : ["/home/sam lee/dohc-copies/Shop-1", "/home/sam\\lee/dohc-copies/Shop-1"];
  expect(fitsToolRules(plain!)).toBe(true);
  expect(fitsToolRules(pattern!)).toBe(false);
  for (const name of ["(Sam)", "[Sam]", "Sam*", "Sam,Lee", "$Sam"])
    expect(fitsToolRules(plain!.replace("dohc-copies", name))).toBe(false);
});
