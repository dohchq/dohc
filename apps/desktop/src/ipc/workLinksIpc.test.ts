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

// The engine as the lookup sees it: each version's files by id, and the moves in History.
type Move = { objectId: string; order: number; from: string; to: string };
function versions(
  adapter: ReturnType<typeof workspace>["adapter"],
  files: Record<string, Record<string, string>>,
  moves: Move[] = [],
) {
  vi.spyOn(adapter, "listMoments").mockImplementation(
    async ({ objectId, beforeMomentOrder = Infinity }) => {
      const moments = moves
        .filter((move) => move.objectId === objectId && move.order < beforeMomentOrder)
        .sort((a, b) => b.order - a.order)
        .map(({ order, from, to }) => ({
          momentOrder: order,
          operation: from ? "rename" : "write",
          path: to,
          ...(from ? { beforePath: from } : {}),
        }));
      return { moments, nextBeforeMomentOrder: null, latestMomentOrder: 9 } as never;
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
const draft = { ...version, id: "draft", kind: "named" as const, name: "Draft" };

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
it.each<[string, { at: string; manifest?: string; moves?: Move[]; opens: string | null }]>([
  [
    "never opens the app whose folder its page moved into",
    {
      at: "Apps/Other/index.html",
      manifest: "Apps/Other/app.publish.json",
      moves: [
        { objectId: "manifest", order: 1, from: "", to: "Apps/Other/app.publish.json" },
        { objectId: "a", order: 5, from: shop, to: "Apps/Other/index.html" },
      ],
      opens: null,
    },
  ],
  ["never opens a folder its page was renamed out of", { at: "Apps/Shop/old.html", opens: null }],
  [
    "stays the same app when it gains an app.publish.json",
    { at: shop, manifest: "Apps/Shop/app.publish.json", opens: "Apps/Shop" },
  ],
  [
    "stays the same app when its folder is renamed",
    {
      at: "Apps/Store/index.html",
      manifest: "Apps/Store/app.publish.json",
      moves: [
        { objectId: "manifest", order: 1, from: "", to: "Apps/Shop/app.publish.json" },
        { objectId: "a", order: 5, from: shop, to: "Apps/Store/index.html" },
        {
          objectId: "manifest",
          order: 6,
          from: "Apps/Shop/app.publish.json",
          to: "Apps/Store/app.publish.json",
        },
      ],
      opens: "Apps/Store",
    },
  ],
])("%s", async (_, { at, manifest, moves, opens }) => {
  const { adapter, link, shown, resolve, active } = workspace();
  const files = { a: at, ...(manifest ? { manifest } : {}) };
  versions(adapter, { main: files, draft: files }, moves);
  const ref = link(app, { path: at });
  const expected = opens
    ? expect.objectContaining({ open: { to: "app", path: opens } })
    : hidden(ref);
  expect(await shown(ref)).toEqual([expected]);
  expect(await resolve(ref)).toEqual([expected]);
  active.mockResolvedValue(draft);
  expect(await shown(ref)).toEqual([expected]);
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
