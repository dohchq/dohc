import { expect, it } from "vitest";
import { GoToIndex, isGoToPathQuery, type GoToListing } from "./quick-open-rank";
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

const ids = (rows: ReturnType<GoToIndex["query"]>) => rows.map((row) => row.id);
// Keep the full-sort oracle independent of the bounded production matcher.
function referenceMatchTier(
  query: string,
  path: string,
  basename = path.slice(path.lastIndexOf("/") + 1),
): number | null {
  const needle = query.toLowerCase(),
    haystack = path.toLowerCase();
  if (!needle) return 2;
  if (basename.toLowerCase().startsWith(needle)) return 0;
  for (let i = 0; i <= haystack.length - needle.length; i++) {
    if ((i === 0 || /[/\-_. ]/.test(haystack[i - 1])) && haystack.startsWith(needle, i)) return 1;
  }
  if (haystack.includes(needle)) return 2;
  let at = 0;
  for (const character of haystack) {
    if (character === needle[at]) at += 1;
    if (at === needle.length) return 3;
  }
  return null;
}

function fullSort(index: GoToIndex, query: string, limit = 50) {
  const pathQuery = isGoToPathQuery(query);
  return index.rows
    .map((row) => {
      let tier = referenceMatchTier(query, row.path, row.label);
      if (row.kind === "app") {
        const titleTier = referenceMatchTier(query, row.label, row.label);
        if (titleTier !== null) tier = tier === null ? titleTier : Math.min(tier, titleTier);
      }
      return { row, tier };
    })
    .filter((candidate) => candidate.tier !== null)
    .sort(
      (a, b) =>
        (pathQuery ? Number(a.row.kind !== "file") - Number(b.row.kind !== "file") : 0) ||
        a.row.pinnedRank - b.row.pinnedRank ||
        a.tier! - b.tier! ||
        a.row.recentRank - b.row.recentRank ||
        a.row.path.length - b.row.path.length ||
        (a.row.path < b.row.path ? -1 : a.row.path > b.row.path ? 1 : 0) ||
        a.row.sourceIndex - b.row.sourceIndex,
    )
    .slice(0, limit)
    .map((candidate) => candidate.row.id);
}

it("indexes all six kinds, keeps source references and workspace locators, and uses kind records", () => {
  const index = new GoToIndex("workspace");
  const app = { root: "trip", title: "Trip planner" };
  const snapshot = listing(["notes.md", "data.sqlite", "src/main.rs"]);
  snapshot.folders = ["empty", "records"];
  update(index, {
    listing: snapshot,
    collections: [{ path: "records", objectId: "records-id" }],
    apps: [app],
    versions: [{ id: "main", name: "Main" }],
    groups: [{ id: "general", name: "General", kind: "channel" }],
  });
  expect(index.rows.map((row) => row.kind)).toEqual([
    "file",
    "file",
    "file",
    "folder",
    "collection",
    "app",
    "version",
    "group",
  ]);
  expect(index.query("planner")[0].record).toBe(app);
  expect(index.query("planner")[0].target).toEqual({
    workspaceId: "workspace",
    kind: "app",
    path: "trip",
  });
  expect(index.query("main.rs")[0].glyphId).toBe("file-code");
  expect(index.query("sqlite")[0].glyphId).toBe("database");
});
it("matches a full scan for every prefix, backspace, replacement, and revision", () => {
  const index = new GoToIndex("workspace");
  update(
    index,
    {
      listing: listing(
        Array.from(
          { length: 750 },
          (_, n) => "src/" + (n % 2 ? "Release" : "report") + "_" + n + ".TS",
        ),
      ),
      apps: [{ root: "tools/app", title: "Release reports" }],
      versions: [{ id: "version", name: "Release" }],
    },
    { pinned: ["src/report_2.TS"], recent: ["src/Release_5.TS"] },
  );
  for (const word of ["report", "Release", "src/", "report_2.TS", "re", "", "missing"]) {
    for (let n = 0; n <= word.length; n++) {
      const query = word.slice(0, n);
      expect(ids(index.query(query)), query).toEqual(fullSort(index, query));
    }
    for (let n = word.length; n >= 0; n--) {
      const query = word.slice(0, n);
      expect(ids(index.query(query)), query).toEqual(fullSort(index, query));
    }
  }
  update(index, { versions: [{ id: "version", name: "Renamed" }] });
  expect(ids(index.query("re"))).toEqual(fullSort(index, "re"));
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
it("withholds path-backed names until a listing supplies ready rule verdicts", () => {
  const index = new GoToIndex("workspace");
  update(index, {
    apps: [{ root: "host-app", title: "Host app" }],
    collections: [{ path: "host-records", objectId: "host" }],
  });
  expect(index.query("host")).toEqual([]);
  update(index, { listing: listing([]) });
  expect(index.query("host")).toHaveLength(2);
});
it("keeps ended-share copies marked ended and drops damaged copies", () => {
  const index = new GoToIndex("workspace");
  const snapshot = listing(["shared-with-me/team/report.md"]);
  snapshot.receivedRoots = [{ path: "shared-with-me/team", ended: true, damaged: false }];
  update(index, { listing: snapshot });
  expect(index.query("report")[0].ended).toBe(true);
  update(index, {
    listing: { ...snapshot, receivedRoots: [{ ...snapshot.receivedRoots[0], damaged: true }] },
  });
  expect(index.query("report")).toEqual([]);
});
it("never indexes DM email-list names, agent channels, or fallback message titles", () => {
  const index = new GoToIndex("workspace");
  const records = [
    {
      id: "general",
      name: "General",
      kind: "channel" as const,
      bodySnippet: "private-message-sentinel",
    },
    { id: "dm", name: "private@example.test", kind: "dm" as const, peerLabel: "Peer" },
    { id: "agent", name: "Private agent", kind: "agent" as const },
  ];
  update(index, { groups: records });
  expect(index.rows.map((row) => row.label)).toEqual(["General"]);
  for (const query of ["private-message-sentinel", "example.test", "Peer", "Private agent"])
    expect(index.query(query)).toEqual([]);
});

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

it("never exposes a cancelled run that would unhide a row", () => {
  const index = new GoToIndex("workspace");
  const source = listing([
    "private/budget.md",
    ...Array.from({ length: 2_000 }, (_, n) => "other/file-" + n + ".ts"),
  ]);
  const hidden = {
    ...source,
    visibility: {
      status: "ready" as const,
      rules: [{ path: "private/budget.md", visibility: "hidden" as const }],
    },
  };
  update(index, { listing: hidden });
  const unhide = index.update({ listing: source });
  let ticks = 0;
  expect(unhide!.step(() => ++ticks)).toBe(false);
  expect(index.query("budget")).toEqual([]);
  const latest = index.update({ listing: hidden });
  expect(unhide!.step(() => ++ticks)).toBe(true);
  expect(index.query("budget")).toEqual([]);
  while (!latest!.step(() => ++ticks)) expect(index.query("budget")).toEqual([]);
  expect(index.query("budget")).toEqual([]);
  update(index, {
    listing: {
      ...hidden,
      files: hidden.files.map((file, n) =>
        n === 500 ? { ...file, path: "other/renamed.ts" } : file,
      ),
    },
  });
  expect(index.query("budget")).toEqual([]);
});
