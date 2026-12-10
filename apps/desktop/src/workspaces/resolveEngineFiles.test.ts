import { expect, it, vi } from "vitest";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import {
  createEngineFileResolver,
  resolveEngineFileTargets,
  workspaceFileRef,
} from "./resolveEngineFiles";

it("pins batches to one version and isolates an oversized legacy hint", async () => {
  const engine = new VersionedLoopbackEngine();
  engine.seedTextFile({ workspace: "w", path: "a.md", text: "a", objectId: "a" });
  const adapter = new VersionedLiveAdapter(
    { close() {}, sendRequest: (request) => engine.sendRequest(request) },
    "w",
    { workspaceId: "w" },
  );
  const draft = await adapter.createNamedVersion({
    workspaceId: "w",
    name: "Draft",
    fromVersionId: "main",
  });
  const resolve = adapter.resolveFiles.bind(adapter);
  const calls = vi.spyOn(adapter, "resolveFiles").mockImplementation(async (input) => {
    const result = await resolve(input);
    if (input.versionId === undefined)
      await adapter.setActiveVersion({ workspaceId: "w", versionId: draft.id });
    return result;
  });
  engine.requests.length = 0;
  const targets = [
    ...Array.from({ length: 129 }, () => ({ objectId: "a" })),
    { path: "x".repeat(49152) },
    { path: "../invalid" },
    { path: "a.md" },
  ];
  const results = await resolveEngineFileTargets(adapter, "w", targets);
  expect(results).toHaveLength(targets.length);
  expect(results.slice(129, 131)).toEqual([{ status: "invalid" }, { status: "invalid" }]);
  expect(results.at(-1)).toEqual({ status: "found", objectId: "a", path: "a.md" });
  expect(calls.mock.calls[0]![0].versionId).toBeUndefined();
  expect(calls.mock.calls.slice(1).every(([input]) => input.versionId === "main")).toBe(true);
});

it("keeps foreign workspace references absent without querying their ids", async () => {
  const resolveFiles = vi.fn(async () => ({ versionId: "main", results: [] }));
  const resolve = createEngineFileResolver(async (_workspace, work) =>
    work({ resolveFiles } as unknown as VersionedLiveAdapter),
  );
  expect(await resolve({ workspaceId: "local" }, [workspaceFileRef("source", "object")])).toEqual([
    { status: "absent" },
  ]);
  expect(resolveFiles).not.toHaveBeenCalled();
});

it("rejects a binding changed during a file resolution await", async () => {
  let current = true;
  const assertCurrent = () => {
    if (!current) throw new Error("Binding changed");
  };
  const resolveFiles = vi.fn(async () => {
    current = false;
    return { versionId: "main", results: [{ status: "found", objectId: "a", path: "a.md" }] };
  });
  const resolve = createEngineFileResolver(async (_workspace, work) =>
    work({ resolveFiles } as unknown as VersionedLiveAdapter, assertCurrent),
  );
  await expect(resolve({ workspaceId: "local" }, [workspaceFileRef("local", "a")])).rejects.toThrow(
    "Binding changed",
  );
});

it("resolves a token through a second admitted share and keeps outside/deleted/missing objects equally absent", async () => {
  const { workspaceFileRefs } = await import("./workspaceFileReferenceScopes");
  const token = "share-object:v1:" + "a".repeat(64),
    source = "share-source:v1:" + "b".repeat(64);
  const pin = { receivedSource: source, grantId: "grant", generation: 2 };
  const workspace = {
    workspaceId: "local",
    shareView: {
      receivedIdentity: pin,
      grantedSelector: { paths: ["docs"], versionId: null, access: "view" },
    },
  };
  const refs = workspaceFileRefs(workspace, token);
  const engine = new VersionedLoopbackEngine();
  engine.seedTextFile({
    workspace: "second-share",
    path: "docs/renamed.md",
    text: "a",
    objectId: token,
  });
  const adapter = new VersionedLiveAdapter(
    { close() {}, sendRequest: (request) => engine.sendRequest(request) },
    "second-share",
    { workspaceId: "second-share" },
  );
  const resolve = createEngineFileResolver(
    async (_workspace, work) => work(adapter),
    async () => [
      {
        workspace: { workspaceId: "second-share" },
        pin,
        selector: { paths: ["docs"], versionId: null, access: "view" },
        assertCurrent() {},
      },
    ],
  );
  expect(await resolve(workspace, refs)).toEqual([
    { status: "found", objectId: token, path: "docs/renamed.md" },
  ]);
  const gone = workspaceFileRefs(workspace, "share-object:v1:" + "c".repeat(64));
  expect(await resolve(workspace, gone)).toEqual([{ status: "absent" }]);
  const outside = createEngineFileResolver(
    async (_workspace, work) => work(adapter),
    async () => [
      {
        workspace: { workspaceId: "second-share" },
        pin,
        selector: { paths: ["other"], versionId: null, access: "view" },
        assertCurrent() {},
      },
    ],
  );
  expect(await outside(workspace, refs)).toEqual([{ status: "absent" }]);
});
it("old handle refs answer absent after rotation without querying old tokens", async () => {
  const { workspaceFileRefs } = await import("./workspaceFileReferenceScopes");
  const oldPin = {
    receivedSource: "share-source:v1:" + "a".repeat(64),
    grantId: "grant",
    generation: 2,
  };
  const nextPin = { ...oldPin, receivedSource: "share-source:v1:" + "b".repeat(64) };
  const selector = { paths: ["docs"], versionId: null, access: "view" as const };
  const workspace = {
    workspaceId: "local",
    shareView: { receivedIdentity: oldPin, grantedSelector: selector },
  };
  const refs = workspaceFileRefs(workspace, "share-object:v1:" + "c".repeat(64));
  const resolveFiles = vi.fn(async () => ({ versionId: "main", results: [] }));
  const resolve = createEngineFileResolver(
    async (_workspace, work) => work({ resolveFiles } as unknown as VersionedLiveAdapter),
    async () => [{ workspace, pin: nextPin, selector, assertCurrent() {} }],
  );
  expect(await resolve(workspace, refs)).toEqual([{ status: "absent" }]);
  expect(resolveFiles).not.toHaveBeenCalled();
});
it("damaged pins, lowered generations, rotation, and pre-token stores never create a received ref", async () => {
  const { workspaceFileRefs, refreshReceivedReferencePin } =
    await import("./workspaceFileReferenceScopes");
  const pin = { receivedSource: "share-source:v1:" + "b".repeat(64), grantId: "g", generation: 2 };
  expect(() =>
    refreshReceivedReferencePin(pin, { receivedIdentity: { ...pin, generation: 1 } }),
  ).toThrow("older access details");
  expect(
    refreshReceivedReferencePin(pin, {
      receivedIdentity: { ...pin, receivedSource: "share-source:v1:" + "c".repeat(64) },
    })?.receivedSource,
  ).not.toBe(pin.receivedSource);
  const view = { grantedSelector: { paths: ["docs"], versionId: null, access: "view" } };
  for (const receivedIdentity of [
    undefined,
    { ...pin, receivedSource: "real-workspace" },
    { ...pin, generation: -1 },
  ])
    expect(
      workspaceFileRefs(
        { workspaceId: "local", shareView: { ...view, receivedIdentity } },
        "share-object:v1:" + "a".repeat(64),
      ),
    ).toEqual([]);
  expect(
    workspaceFileRefs(
      { workspaceId: "local", shareView: { ...view, receivedIdentity: pin } },
      "object-share-old",
    ),
  ).toEqual([]);
  for (const shareView of [null, false, "damaged"]) {
    expect(workspaceFileRefs({ workspaceId: "local", shareView }, "object-share-old")).toEqual([]);
  }
});
