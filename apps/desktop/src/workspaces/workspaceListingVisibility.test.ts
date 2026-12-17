import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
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
async function workspace(policy?: string) {
  const rootPath = await createTestScratch("listing-visibility-");
  await mkdir(join(rootPath, ".dohc"));
  if (policy !== undefined) await writeFile(join(rootPath, ".dohc/visibility.toml"), policy);
  return { rootPath };
}
describe("workspace listing visibility", () => {
  it("reports hidden files, nested descendants and app and Collection roots with search's verdicts", async () => {
    const owner = await workspace(rules);
    const visibility = await readWorkspaceListingVisibility(owner);
    expect(visibility.status).toBe("ready");
    const visibilityForPath = prepareVisibilityPolicy(visibility.rules);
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
    for (const path of [...listing.files.map((file) => file.path), ...listing.folders]) {
      const searchable = search.fileVisibility({ path } as Parameters<
        typeof search.fileVisibility
      >[0]).searchable;
      expect(visibilityForPath(path).visibility !== "hidden", path).toBe(searchable);
    }
    expect(ListWorkspaceFilesResult.parse({ ...listing, visibility }).visibility).toEqual(
      visibility,
    );
  });
  it.each(['[[rule]]\npath = "private/**"\nvisibility = "oops"', 'rule = "oops"'])(
    "fails closed like search on malformed policy %s",
    async (policy) => {
      const owner = await workspace(policy);
      expect(await readWorkspaceListingVisibility(owner)).toEqual({
        status: "degraded",
        rules: [],
      });
      expect(resolveEngineSearchPolicy(await readWorkspaceEnginePolicy(owner.rootPath)).kind).toBe(
        "blocked",
      );
    },
  );
});

it("leaves received-share paths under their canonical selector instead of the host policy", async () => {
  const owner = await workspace('[[rule]]\npath = "**"\nvisibility = "hidden"');
  const mount = {
    shareId: "share-a",
    label: "team",
    granterEmail: "alice@example.com",
    relayUrl: "https://relay.example",
    grantedSelector: { paths: [], versionId: "main", access: "view" as const },
  };
  expect(await readWorkspaceListingVisibility(owner)).toEqual({
    status: "ready",
    rules: [{ path: "**", visibility: "hidden" }],
  });
  expect(
    await readWorkspaceListingVisibility({
      ...owner,
      shareView: {
        shareId: mount.shareId,
        granterEmail: mount.granterEmail,
        genericChatWritable: false,
        grantedSelector: mount.grantedSelector,
      },
    }),
  ).toEqual({ status: "ready", rules: [] });
});
