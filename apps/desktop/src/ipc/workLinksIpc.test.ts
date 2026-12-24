import { afterEach, expect, it, vi } from "vitest";
import type { WorkReferenceResolution } from "@dohc/workspace-engine-client/daemon";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { invalidateDatasetAddresses } from "../workspaces/datasetAddress";
import { createDescribeWorkReferencesHandler } from "./workLinksIpc";

const workspaceId = "w";
const datasetId = "74d36de8-7293-4371-9a65-6b3a2a2865b8";
const definition = JSON.stringify({ datasetId });
const version = { id: "main", kind: "main" as const, name: "Main", workspaceId, createdAtMs: 1 };
const app = { kind: "app" as const, versionId: "main", objectId: "a" };
const record = {
  kind: "transactionalRecord" as const,
  datasetId,
  tableId: "people",
  recordId: "007",
};
type Found = Extract<WorkReferenceResolution, { status: "found" }>;
const hidden = (reference: string) => ({ reference, kind: null, label: "", open: null });

function workspace() {
  const files = new Map([["Club/dataset.json", definition]]);
  const adapter = sourceCaptureAdapter(files);
  const active = vi.spyOn(adapter, "getActiveVersion").mockResolvedValue(version);
  const mappings = new Map<string, Found>();
  const link = (target: Found["target"], info: Pick<Found, "path" | "title"> = {}) => {
    const reference = String.fromCharCode(65 + mappings.size).repeat(43);
    mappings.set(reference, {
      status: "found",
      reference,
      state: "live",
      registration: "registered",
      createdAtMs: 1,
      target,
      ...info,
    });
    return reference;
  };
  vi.spyOn(adapter, "resolveWorkReference").mockImplementation(
    async ({ reference }) => mappings.get(reference) ?? { status: "unknown" },
  );
  const operation = { workspace: workspaceId, signal: new AbortController().signal };
  const describe = createDescribeWorkReferencesHandler({
    withEngineAdapter: async (_, work) => work(adapter),
  });
  const resolve = async (...references: string[]) =>
    (await describe({ workspaceId, references }, { operation, agent: true })).links;
  const placement = async (...references: string[]) =>
    (await describe({ workspaceId, references }, { operation, agent: "placement" })).links;
  const shown = async (...references: string[]) =>
    (await describe({ workspaceId, references }, { operation })).links;
  const shared = async (...references: string[]) =>
    (await describe({ workspaceId, references }, { operation, shareView: true })).links;
  return { adapter, files, active, link, resolve, placement, shown, shared };
}
afterEach(() => invalidateDatasetAddresses({ workspaceId }));

it("resolves Markdown pages only for placement without disclosing file paths to agent lookups", async () => {
  const { link, resolve, placement, active } = workspace();
  const file = { ...app, kind: "file" as const };
  const pages = ["Desk.md", "Event/Volunteer brief.MARKDOWN"];
  const refs = pages.map((path) => link(file, { path }));
  const restricted = [
    link(file, { path: "contacts.csv" }),
    link(file, { path: ".env/Notes.md" }),
    link(file, { path: "shared-with-me/Event/Desk.md" }),
    link(file, { path: ".dohc/internal.md" }),
    link({ ...file, versionId: "draft" }, { path: "draft.md" }),
    link(
      { kind: "documentRecord", versionId: "main", recordId: "guest" },
      { path: "Guests/Bea.md" },
    ),
    link({ kind: "chat", channelId: "private" }, { title: "Hidden" }),
  ];
  expect(await resolve(...refs)).toEqual(refs.map(hidden));
  expect(await placement(...refs, ...restricted)).toEqual([
    ...pages.map((path, i) => ({
      reference: refs[i],
      kind: "file",
      label: path,
      versionId: "main",
      open: { to: "file", path },
    })),
    ...restricted.map(hidden),
  ]);
  active.mockResolvedValue(null);
  expect(await placement(...refs)).toEqual(refs.map(hidden));
});

const draft = { ...version, id: "draft", kind: "named" as const, name: "Draft" };

// The engine as the lookup sees it: each version's files by id, and History.
type Moment = { objectId: string; in?: string; path: string; beforePath?: string };
function versions(
  adapter: ReturnType<typeof workspace>["adapter"],
  files: Record<string, Record<string, string>>,
  history: Moment[] = [],
  // How much of Main's history came before the draft was made.
  forkedAfter = history.length,
) {
  const fork = history.slice(0, forkedAfter).findLastIndex((moment) => !moment.in);
  vi.spyOn(adapter, "listVersions").mockResolvedValue([
    version,
    {
      ...draft,
      forkPoint: { versionId: "main", ...(fork < 0 ? {} : { momentId: `moment-${fork}` }) },
    },
  ]);
  vi.spyOn(adapter, "getMoment").mockImplementation(
    async ({ momentId }) => ({ momentOrder: Number(momentId.split("-")[1]) }) as never,
  );
  // History pages through one file's changes, in one version or in all of them, newest first.
  vi.spyOn(adapter, "listMoments").mockImplementation(
    async ({ versionId: only, objectId, limit = 100, beforeMomentOrder = Infinity }) => {
      const moments = history
        .map(({ in: versionId = "main", ...moment }, momentOrder) => ({
          ...moment,
          versionId,
          momentOrder,
          operation: moment.beforePath ? "rename" : "write",
        }))
        .filter(
          (moment) =>
            moment.objectId === objectId &&
            moment.momentOrder < beforeMomentOrder &&
            (only === undefined || moment.versionId === only),
        )
        .reverse();
      const page = moments.slice(0, limit);
      const nextBeforeMomentOrder = moments.length > limit ? page.at(-1)!.momentOrder : null;
      return { moments: page, nextBeforeMomentOrder, latestMomentOrder: 9 } as never;
    },
  );
  return vi.spyOn(adapter, "resolveFiles").mockImplementation(async ({ versionId, targets }) => ({
    versionId: versionId!,
    results: targets.map((target) => {
      const [objectId, path] =
        Object.entries(files[versionId!] ?? {}).find(([id, at]) =>
          "objectId" in target ? id === target.objectId : at === target.path,
        ) ?? [];
      return objectId && path ? { status: "found", objectId, path } : { status: "absent" };
    }),
  }));
}

it("shows the window the open version's copy of work made in another version, and agents nothing new", async () => {
  const { adapter, link, resolve, placement, shown, shared, active } = workspace();
  const file = { ...app, kind: "file" as const };
  const lookups = versions(adapter, {
    draft: { kept: "Kept.md", renamed: "New name.md", app: "Garden/index.html" },
  });
  const refs = [
    link({ ...file, objectId: "kept" }, { path: "Kept.md" }),
    link({ ...file, objectId: "renamed" }, { path: "Old name.md" }),
    link({ ...app, objectId: "app" }, { path: "Garden/index.html" }),
    link({ ...file, objectId: "main-only" }, { path: "Main only.md" }),
  ];
  const paths = async () => (await shown(...refs)).map(({ label }) => label);
  const onMain = ["Kept.md", "Old name.md", "Garden", "Main only.md"];
  expect(await paths()).toEqual(onMain);
  lookups.mockClear();

  active.mockResolvedValue(draft);
  expect(await resolve(...refs)).toEqual(refs.map(hidden));
  expect(await placement(...refs)).toEqual(refs.map(hidden));
  // A received canvas answers its agents through the same read.
  expect(await shared(...refs)).toEqual(refs.map(hidden));
  expect(lookups).not.toHaveBeenCalled();
  const views = await shown(...refs);
  expect(views.map(({ label }) => label)).toEqual(["Kept.md", "New name.md", "Garden", ""]);
  expect(views.slice(0, 3).every(({ versionId }) => versionId === "draft")).toBe(true);
  expect(views[3]).toEqual(hidden(refs[3]!));

  active.mockResolvedValue(version);
  expect(await paths()).toEqual(onMain);
});

it("never shows another file at the path of one the open version doesn't have", async () => {
  const { adapter, link, shown, active } = workspace();
  versions(adapter, { draft: { other: "Plan.md" }, sibling: { other: "Plan.md" } });
  const page = link({ ...app, kind: "file", objectId: "plan" }, { path: "Plan.md" });
  for (const id of ["draft", "sibling"]) {
    active.mockResolvedValue({ ...draft, id });
    expect(await shown(page)).toEqual([hidden(page)]);
  }
});

const shop = "Apps/Shop/index.html";
const at = (folder: string, name = "index.html") => `Apps/${folder}/${name}`;
const manifest = (folder: string) => at(folder, "app.publish.json");
const edits = Array.from({ length: 1_200 }, () => ({ objectId: "a", path: at("Other") }));
it.each<[string, { at: string; manifest?: boolean; history?: Moment[]; opens: string | null }]>([
  [
    "never opens the app whose folder its page moved into, however long ago",
    {
      at: at("Other"),
      manifest: true,
      history: [
        { objectId: "manifest", path: manifest("Other") },
        { objectId: "a", path: shop },
        { objectId: "a", path: at("Other"), beforePath: shop },
        ...edits,
      ],
      opens: null,
    },
  ],
  [
    "never opens the app whose folder a merge moved its page into",
    {
      at: at("Other"),
      manifest: true,
      history: [
        { objectId: "manifest", path: manifest("Other") },
        { objectId: "a", path: shop },
        { objectId: "a", path: shop },
        { objectId: "a", path: at("Other") },
      ],
      opens: null,
    },
  ],
  ["never opens a folder its page was renamed out of", { at: "Apps/Shop/old.html", opens: null }],
  [
    "stays the same app when it gains an app.publish.json",
    {
      at: shop,
      manifest: true,
      history: [
        { objectId: "a", path: shop },
        { objectId: "manifest", path: manifest("Shop") },
      ],
      opens: "Apps/Shop",
    },
  ],
  [
    "stays the same app whatever another version did with its page",
    {
      at: shop,
      manifest: true,
      history: [
        { objectId: "a", path: shop },
        { objectId: "manifest", path: manifest("Shop") },
        { objectId: "a", in: "sibling", path: at("Other"), beforePath: shop },
        { objectId: "a", path: shop },
      ],
      opens: "Apps/Shop",
    },
  ],
  [
    "stays the same app when another version moved its page before it gained an app.publish.json",
    {
      at: shop,
      manifest: true,
      history: [
        { objectId: "a", path: shop },
        { objectId: "a", in: "sibling", path: at("Other"), beforePath: shop },
        { objectId: "manifest", path: manifest("Shop") },
      ],
      opens: "Apps/Shop",
    },
  ],
  [
    "stays the same app when another version moved its page away and back",
    {
      at: shop,
      manifest: true,
      history: [
        { objectId: "a", path: shop },
        { objectId: "manifest", path: manifest("Shop") },
        { objectId: "a", in: "sibling", path: at("Other"), beforePath: shop },
        { objectId: "a", in: "sibling", path: shop, beforePath: at("Other") },
      ],
      opens: "Apps/Shop",
    },
  ],
  [
    "stays the same app when it gains an app.publish.json after its folder was renamed",
    {
      at: at("Store"),
      manifest: true,
      history: [
        { objectId: "a", path: shop },
        { objectId: "a", path: at("Store"), beforePath: shop },
        { objectId: "manifest", path: manifest("Store") },
      ],
      opens: "Apps/Store",
    },
  ],
  [
    "stays the same app when a merge brings its renamed folder, one file after the other",
    {
      at: at("Store"),
      manifest: true,
      history: [
        { objectId: "a", path: shop },
        { objectId: "manifest", path: manifest("Shop") },
        { objectId: "manifest", path: manifest("Shop") },
        { objectId: "a", path: shop },
        { objectId: "manifest", path: manifest("Store") },
        { objectId: "a", path: at("Store") },
      ],
      opens: "Apps/Store",
    },
  ],
  [
    "stays the same app when its folder is renamed",
    {
      at: at("Store"),
      manifest: true,
      history: [
        { objectId: "a", path: shop },
        { objectId: "manifest", path: manifest("Shop") },
        { objectId: "a", path: at("Store"), beforePath: shop },
        { objectId: "manifest", path: manifest("Store"), beforePath: manifest("Shop") },
      ],
      opens: "Apps/Store",
    },
  ],
])("%s", async (_, { at: path, manifest: hasManifest, history, opens }) => {
  const { adapter, link, shown, resolve, active } = workspace();
  const folder = path.slice(0, path.lastIndexOf("/"));
  const files = { a: path, ...(hasManifest ? { manifest: `${folder}/app.publish.json` } : {}) };
  const lookups = versions(adapter, { main: files, draft: files }, history);
  const ref = link(app, { path });
  const expected = opens
    ? expect.objectContaining({ open: { to: "app", path: opens } })
    : hidden(ref);
  expect(await shown(ref)).toEqual([expected]);
  active.mockResolvedValue(draft);
  expect(await shown(ref)).toEqual([expected]);
  // An agent's lookup answers from the reference alone.
  active.mockResolvedValue(version);
  lookups.mockClear();
  expect(await resolve(ref)).toMatchObject([{ open: { to: "app", path: folder } }]);
  expect(lookups).not.toHaveBeenCalled();
});

it("reads an app's history in a version only up to where that version was made", async () => {
  const { adapter, link, shown, active } = workspace();
  const files = { a: shop, manifest: manifest("Shop") };
  const history = [
    { objectId: "a", path: shop },
    { objectId: "manifest", path: manifest("Shop") },
    // Main went on without the draft: the page left, and the other file left and came back.
    { objectId: "a", path: at("Elsewhere"), beforePath: shop },
    { objectId: "manifest", path: manifest("Other"), beforePath: manifest("Shop") },
    { objectId: "manifest", path: manifest("Shop"), beforePath: manifest("Other") },
  ];
  versions(adapter, { draft: files }, history, 2);
  const ref = link({ ...app, versionId: "draft" }, { path: shop });
  active.mockResolvedValue(draft);
  expect(await shown(ref)).toMatchObject([{ open: { to: "app", path: "Apps/Shop" } }]);
});

it("finds an app in a version made from one that had no changes yet", async () => {
  const { adapter, link, shown, active } = workspace();
  const files = { a: shop, manifest: manifest("Shop") };
  versions(adapter, { main: files, nested: files }, [
    { objectId: "a", path: shop },
    { objectId: "manifest", path: manifest("Shop") },
    // The draft went on after the nested version was made from it.
    { objectId: "a", in: "draft", path: at("Elsewhere"), beforePath: shop },
    { objectId: "a", in: "draft", path: shop, beforePath: at("Elsewhere") },
    { objectId: "manifest", in: "draft", path: manifest("Other"), beforePath: manifest("Shop") },
    { objectId: "manifest", in: "draft", path: manifest("Shop"), beforePath: manifest("Other") },
  ]);
  const nested = { ...draft, id: "nested", forkPoint: { versionId: "draft" } };
  const known = await adapter.listVersions({ workspaceId });
  vi.spyOn(adapter, "listVersions").mockResolvedValue([...known, nested]);
  active.mockResolvedValue(nested);
  expect(await shown(link(app, { path: shop }))).toMatchObject([
    { open: { to: "app", path: "Apps/Shop" } },
  ]);
});

it.each([
  ["stays the same app when a merge brings its two files at once", "Shop", "Apps/Shop"],
  ["never opens the app its page had moved into before a merge brought both", "Other", null],
])("%s", async (_, folder, opens) => {
  const { adapter, link, shown } = workspace();
  const files = { a: at(folder), manifest: manifest(folder) };
  const moved = { objectId: "a", in: "draft", path: at("Other"), beforePath: shop };
  const history = [
    { objectId: "a", in: "draft", path: shop },
    { objectId: "manifest", in: "draft", path: manifest(folder) },
    ...(folder === "Other" ? [moved] : []),
    { objectId: "manifest", path: manifest(folder) },
    { objectId: "a", path: at(folder) },
  ];
  versions(adapter, { main: files, draft: files }, history, 0);
  const ref = link({ ...app, versionId: "draft" }, { path: at(folder) });
  const expected = opens ? expect.objectContaining({ open: { to: "app", path: opens } }) : null;
  expect(await shown(ref)).toEqual([expected ?? hidden(ref)]);
});

it("gives an owner helper the active app and typed address without revealing other work", async () => {
  const { link, resolve } = workspace();
  const signup = link(app, { path: "Apps/Signup/index.html" });
  const volunteer = link(record);
  const restricted = [
    link({ kind: "chat", channelId: "private" }, { title: "Confidential" }),
    link({ ...app, kind: "file" }, { path: "private.md" }),
    link({ ...app, versionId: "draft" }, { path: "Other/index.html" }),
    link(app, { path: "shared-with-me/Club/index.html" }),
    link(app, { path: ".dohc/private/index.html" }),
    "Z".repeat(43),
  ];
  expect(await resolve(signup, volunteer, ...restricted)).toEqual([
    {
      reference: signup,
      kind: "app",
      label: "Apps/Signup",
      versionId: "main",
      open: { to: "app", path: "Apps/Signup" },
    },
    {
      reference: volunteer,
      kind: "data",
      label: "Club",
      open: {
        to: "data",
        datasetPath: "Club/dataset.json",
        datasetId,
        tableId: "people",
        recordId: "007",
      },
    },
    ...restricted.map(hidden),
  ]);
});

it("follows a move without guessing between copies or disclosing a received Collection", async () => {
  const { files, link, resolve } = workspace();
  const ref = link(record);
  const read = async () => {
    invalidateDatasetAddresses({ workspaceId });
    return (await resolve(ref))[0];
  };
  expect((await read())?.label).toBe("Club");
  files.set("Next/dataset.json", definition);
  expect(await read()).toEqual(hidden(ref));
  files.delete("Club/dataset.json");
  expect((await read())?.open).toMatchObject({ datasetPath: "Next/dataset.json", recordId: "007" });
  files.clear();
  expect(await read()).toEqual(hidden(ref));
  files.set("Shared-with-me/Club/dataset.json", definition);
  expect(await read()).toEqual(hidden(ref));
});
