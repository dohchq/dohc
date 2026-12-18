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
  return { files, active, link, resolve, placement };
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

it("returns no work without an active version and refuses a switch during the lookup", async () => {
  const { active, link, resolve } = workspace();
  const ref = link(app, { path: "Signup/index.html" });
  active.mockResolvedValue(null);
  expect(await resolve(ref)).toEqual([hidden(ref)]);
  active.mockResolvedValueOnce(version);
  await expect(resolve(ref)).rejects.toThrow(/workspace version changed/);
});

it("still describes every other widget when one reference fails to resolve", async () => {
  const files = new Map<string, string>();
  const adapter = sourceCaptureAdapter(files);
  vi.spyOn(adapter, "getActiveVersion").mockResolvedValue(version);
  const good = "A".repeat(43);
  const broken = "B".repeat(43);
  vi.spyOn(adapter, "resolveWorkReference").mockImplementation(async ({ reference }) => {
    if (reference === broken) throw new Error("engine could not read this object");
    return {
      status: "found",
      reference,
      state: "live",
      registration: "registered",
      createdAtMs: 1,
      target: { ...app, kind: "file" },
      path: "flyer.pdf",
    };
  });
  const describe = createDescribeWorkReferencesHandler({
    withEngineAdapter: async (_, work) => work(adapter),
  });
  const operation = { workspace: workspaceId, signal: new AbortController().signal };
  const { links } = await describe({ workspaceId, references: [good, broken] }, { operation });
  expect(links[0]).toMatchObject({ reference: good, open: { to: "file", path: "flyer.pdf" } });
  expect(links[1]).toEqual(hidden(broken));
  await expect(describe({ workspaceId, references: [broken] }, { operation })).rejects.toThrow(
    "engine could not read this object",
  );
});
