import { expect, it, vi } from "vitest";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { createEngineFileResolver, workspaceFileRef } from "./resolveEngineFiles";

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
