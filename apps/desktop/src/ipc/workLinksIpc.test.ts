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

// The engine as the lookup sees it: each version's files by id, what the last merge at a path carried
// or the versions started from, and how each file began.
function versions(
  adapter: ReturnType<typeof workspace>["adapter"],
  files: Record<string, Record<string, string>>,
  history: {
    base?: Record<string, string>;
    began?: Record<string, { by: "merge" | "update" | "save"; path: string }>;
  } = {},
) {
  vi.spyOn(adapter, "compareTextFileVersions").mockImplementation(
    async ({ path }) =>
      ({ base: history.base?.[path] ? { objectId: history.base[path] } : null }) as never,
  );
  vi.spyOn(adapter, "listMoments").mockImplementation(async ({ objectId, beforeMomentOrder }) => {
    const began = history.began?.[objectId!];
    const edit = { momentOrder: 9, operation: "write", beforePresent: true, path: "Later.md" };
    // Two pages, so the lookup has to read back to how the file began.
    const moments =
      beforeMomentOrder === undefined
        ? [edit]
        : began
          ? [
              {
                ...edit,
                momentOrder: 1,
                beforePresent: false,
                path: began.path,
                metadataCorrelationId:
                  began.by === "save" ? "authored-write-1" : `version-${began.by}-1`,
              },
            ]
          : [];
    return {
      moments,
      nextBeforeMomentOrder: beforeMomentOrder === undefined ? 9 : null,
      latestMomentOrder: 9,
    } as never;
  });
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
  expect(lookups).not.toHaveBeenCalled();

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

it.each([
  ["another file renamed onto the path of one deleted here", { budget: "Plan.md" }, "plan", "save"],
  ["a file deleted and made again here", { again: "Plan.md" }, "plan", "save"],
  ["a file made here that Main made on its own too", { again: "Plan.md" }, undefined, "save"],
  ["a file an update brought here at another path", { again: "Plan.md" }, "plan", "elsewhere"],
] as const)("never shows a widget %s", async (_, files, base, began) => {
  const { adapter, link, shown, active } = workspace();
  const [found] = Object.keys(files);
  versions(
    adapter,
    { draft: files },
    {
      base: base && { "Plan.md": base },
      began: {
        [found!]:
          began === "save"
            ? { by: "save", path: "Plan.md" }
            : { by: "update", path: "Somewhere else.md" },
        plan: { by: "save", path: "Plan.md" },
      },
    },
  );
  const page = link({ ...app, kind: "file", objectId: "plan" }, { path: "Plan.md" });
  active.mockResolvedValue(draft);
  expect(await shown(page)).toEqual([hidden(page)]);
});

it("follows a file that a merge or an update copied under a new id, both ways", async () => {
  const { adapter, link, shown, active } = workspace();
  const file = { ...app, kind: "file" as const };
  versions(
    adapter,
    { main: { "main-copy": "Tickets.md" }, draft: { "draft-copy": "Tickets.md" } },
    {
      base: { "Tickets.md": "draft-copy" },
      began: {
        "draft-copy": { by: "save", path: "Tickets.md" },
        "main-copy": { by: "merge", path: "Tickets.md" },
      },
    },
  );
  const inDraft = link(
    { ...file, versionId: "draft", objectId: "draft-copy" },
    { path: "Tickets.md" },
  );
  const inMain = link({ ...file, objectId: "main-copy" }, { path: "Tickets.md" });
  expect((await shown(inDraft))[0]).toMatchObject({ label: "Tickets.md", versionId: "main" });
  active.mockResolvedValue(draft);
  expect((await shown(inMain))[0]).toMatchObject({ label: "Tickets.md", versionId: "draft" });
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
