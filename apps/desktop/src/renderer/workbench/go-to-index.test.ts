import { expect, it } from "vitest";
import { GoToIndex, type GoToListing } from "./quick-open-rank";
function update(index: GoToIndex, ...args: Parameters<GoToIndex["update"]>) {
  const run = index.update(...args);
  while (run && !run.step(() => 0)) {
    /* Drain preparation for ranking tests. */
  }
}
const listing = (paths: string[]): GoToListing => ({
  files: paths.map((path) => ({ path, kind: "file" })),
  folders: [],
  visibility: { status: "ready", rules: [] },
  receivedRoots: [],
});

it("applies private pattern rules to every nested Go to path", () => {
  const index = new GoToIndex("workspace");
  const source = listing(["public.md", "private/secret.md", "private/deep/note.md"]);
  source.folders = ["private", "private/deep"];
  source.visibility.rules = [{ path: "private/**", visibility: "hidden" }];
  update(index, { listing: source });
  expect(index.query("public")).toHaveLength(1);
  expect(index.query("secret")).toEqual([]);
  expect(index.query("note")).toEqual([]);
});
for (const status of ["degraded", "unavailable"] as const) {
  it(
    "withholds every host path kind for a " + status + " policy and preserves mounted selectors",
    () => {
      const index = new GoToIndex("workspace");
      const snapshot = listing(["host.md", "shared-with-me/team/shared.md"]);
      snapshot.folders = ["host-folder", "host-records", "shared-with-me/team/folder"];
      snapshot.receivedRoots = [{ path: "shared-with-me/team", ended: false, damaged: false }];
      update(index, {
        listing: { ...snapshot, visibility: { status, rules: [] } },
        collections: [
          { path: "host-records", objectId: "host" },
          { path: "shared-with-me/team/records", objectId: "shared" },
        ],
        apps: [
          { root: "host-app", title: "Host app" },
          { root: "shared-with-me/team/app", title: "Shared app" },
        ],
        versions: [{ id: "main", name: "Main" }],
        groups: [{ id: "general", name: "General", kind: "channel" }],
      });
      expect(index.rows.map((row) => row.kind)).toEqual([
        "file",
        "folder",
        "collection",
        "app",
        "version",
        "group",
      ]);
      expect(index.query("host")).toEqual([]);
      update(index, { listing: snapshot });
      expect(index.query("host")).toHaveLength(4);
      update(index, {
        listing: {
          ...snapshot,
          visibility: {
            status: "ready",
            rules: [
              { path: "host.md", visibility: "hidden" },
              { path: "host-folder", visibility: "hidden" },
              { path: "host-records", visibility: "hidden" },
              { path: "host-app", visibility: "hidden" },
            ],
          },
        },
      });
      expect(index.query("host")).toEqual([]);
      update(index, {
        listing: { ...snapshot, files: snapshot.files.slice(0, 1), receivedRoots: [] },
      });
      expect(index.query("shared.md")).toEqual([]);
    },
  );
}
