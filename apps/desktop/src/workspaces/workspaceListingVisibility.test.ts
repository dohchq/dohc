import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ListWorkspaceFilesResult } from "../ipc/bridgeContract";
import { createTestScratch } from "./testTemp";
import { readWorkspaceEnginePolicy, resolveEngineSearchPolicy } from "./workspaceEnginePolicyFile";
import { readWorkspaceListingVisibility } from "./workspaceListingVisibility";

const listing = {
  files: [
    "visible.md",
    "private/hidden.md",
    "private/nested/hidden.md",
    "private/nested/public.md",
    "app/index.html",
    "data/records.md",
  ].map((path) => ({ path, kind: "file" as const })),
  folders: ["private", "private/nested", "app", "data"],
};
const rules = [
  "[[rule]]",
  'path = "private"',
  'visibility = "hidden"',
  "[[rule]]",
  'path = "private/**"',
  'visibility = "hidden"',
  "[[rule]]",
  'path = "private/nested/public.md"',
  'visibility = "visible"',
  "[[rule]]",
  'path = "app"',
  'visibility = "hidden"',
  "[[rule]]",
  'path = "data"',
  'visibility = "hidden"',
].join("\n");
async function workspace(policy: string) {
  const rootPath = await createTestScratch("listing-visibility-");
  await mkdir(join(rootPath, ".dohc"));
  await writeFile(join(rootPath, ".dohc/visibility.toml"), policy);
  return { rootPath };
}
describe("workspace listing visibility", () => {
  it("reports hidden files, nested descendants and app and Collection roots with search's verdicts", async () => {
    const owner = await workspace(rules);
    const visibility = await readWorkspaceListingVisibility(owner);
    expect(visibility.status).toBe("ready");
    const visibilityForPath = prepareVisibilityPolicy(visibility.rules, visibility.ignoresCase);
    expect(
      [...listing.files.map((file) => file.path), ...listing.folders].filter(
        (path) => visibilityForPath(path).visibility === "hidden",
      ),
    ).toEqual([
      "private/hidden.md",
      "private/nested/hidden.md",
      "private",
      "private/nested",
      "app",
      "data",
    ]);
    const search = resolveEngineSearchPolicy(await readWorkspaceEnginePolicy(owner.rootPath));
    expect(search.kind).toBe("search");
    if (search.kind !== "search") throw new Error("Policy unexpectedly blocked search");
    for (const path of [
      ...listing.files.map((file) => file.path),
      ...listing.folders,
      "Private/hidden.md",
      "Private/Nested/Public.md",
    ]) {
      const searchable = search.fileVisibility({ path } as Parameters<
        typeof search.fileVisibility
      >[0]).searchable;
      expect(visibilityForPath(path).visibility !== "hidden", path).toBe(searchable);
    }
    expect(ListWorkspaceFilesResult.parse({ ...listing, visibility }).visibility).toEqual({
      ...visibility,
      ignoresCase: existsSync(join(owner.rootPath, ".DOHC")),
    });
  });
  it("fails closed like search on a malformed policy", async () => {
    const owner = await workspace('[[rule]]\npath = "private/**"\nvisibility = "oops"');
    expect(await readWorkspaceListingVisibility(owner)).toEqual({
      status: "degraded",
      rules: [],
    });
    expect(resolveEngineSearchPolicy(await readWorkspaceEnginePolicy(owner.rootPath)).kind).toBe(
      "blocked",
    );
  });
});
