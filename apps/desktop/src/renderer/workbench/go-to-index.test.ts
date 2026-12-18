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

it("subtracts only host rule verdicts, leaving .env and mounted names findable after a policy edit", () => {
  const index = new GoToIndex("workspace");
  const snapshot = listing([".env", "private/budget.md", "shared-with-me/team/budget.md"]);
  snapshot.folders = ["private"];
  snapshot.receivedRoots = [{ path: "shared-with-me/team", ended: false, damaged: false }];
  update(index, { listing: snapshot });
  expect(index.query(".env")[0].path).toBe(".env");
  expect(index.query("budget")).toHaveLength(2);
  update(index, {
    listing: {
      ...snapshot,
      visibility: {
        status: "ready",
        rules: [
          { path: "private", visibility: "hidden" },
          { path: "private/budget.md", visibility: "hidden" },
          { path: "shared-with-me/team/budget.md", visibility: "hidden" },
        ],
      },
    },
  });
  expect(index.query("budget").map((row) => row.path)).toEqual(["shared-with-me/team/budget.md"]);
  expect(index.rows.some((row) => row.path === "private")).toBe(false);
  expect(index.query(".env")[0].path).toBe(".env");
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

it("withholds unsafe partial revisions across every source pass", () => {
  const index = new GoToIndex("workspace");
  update(index, { listing: listing(["previous.md"]) });
  const revision = index.revision;
  const source = listing(Array.from({ length: 200 }, (_, n) => "docs/report-" + n + ".ts"));
  source.folders = Array.from({ length: 100 }, (_, n) => "folder-" + n);
  source.visibility.rules = source.folders.map((path) => ({ path, visibility: "hidden" as const }));
  const run = index.update(
    {
      listing: source,
      collections: Array.from({ length: 100 }, (_, n) => ({
        path: "collection-" + n,
        objectId: String(n),
      })),
      apps: Array.from({ length: 100 }, (_, n) => ({ root: "app-" + n, title: "App " + n })),
      versions: Array.from({ length: 100 }, (_, n) => ({ id: String(n), name: "Version " + n })),
      groups: Array.from({ length: 100 }, (_, n) => ({
        id: String(n),
        name: "Excluded " + n,
        kind: "dm" as const,
      })),
    },
    { pinned: source.folders, recent: source.files.map((file) => file.path) },
  );
  let time = 0,
    slices = 0;
  const clock = () => {
    time += 0.25;
    return time;
  };
  let done = false;
  while (!done) {
    expect(index.preparing).toBe(true);
    expect(index.query("previous")).toEqual([]);
    expect(index.rows).toEqual([]);
    expect(index.revision).toBe(revision);
    done = run!.step(clock);
    slices += 1;
  }
  expect(slices).toBeGreaterThan(1);
  expect(index.preparing).toBe(false);
  expect(index.query("report")).toHaveLength(50);
  expect(index.query("Excluded")).toEqual([]);
});
