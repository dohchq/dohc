import { expect, it, vi } from "vitest";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import {
  createReceivedFileReferenceScopes,
  type ReceivedScopeDependencies,
  workspaceFileRefs,
} from "./workspaceFileReferenceScopes";
import { createEngineFileResolver } from "./resolveEngineFiles";
import type { ShareMountRecord, ShareViewIdentity } from "./registryStore";

const token = "share-object:v1:" + "a".repeat(64);
const pin = {
  receivedSource: "share-source:v1:" + "b".repeat(64),
  grantId: "grant",
  generation: 2,
};
const selector = { paths: ["docs"], versionId: null, access: "view" as const };
const attachmentId = Symbol("attachment");
const workspace = { workspaceId: "host", rootPath: "C:/host", attachmentId };

function harness(mounted = false) {
  const view: ShareViewIdentity = {
    shareId: "share",
    granterEmail: null,
    genericChatWritable: false,
    grantedSelector: structuredClone(selector),
    receivedIdentity: { ...pin },
    relayUrl: "https://relay.example/",
    recipientUserId: "recipient",
  };
  const mount: ShareMountRecord = { ...view, label: "alex", relayUrl: "https://relay.example/" };
  const registry = {
    rootPath: workspace.rootPath,
    shareView: mounted ? undefined : view,
    shareMounts: mounted ? [mount] : [],
  };
  let credentials = { userId: "recipient", relayUrl: "https://relay.example" };
  let duringResolve: () => void = () => undefined;
  const deps: ReceivedScopeDependencies<typeof workspace> = {
    findWorkspace: () => registry,
    currentAttachment: () => attachmentId,
    isCurrentAttachment: (_id, expected) => attachmentId === expected,
    warmCredentials: vi.fn(async () => undefined),
    credentials: () => credentials,
    credentialGeneration: () => 1,
    mountWorkspace: (_host, record) => ({
      workspaceId: "mount-store",
      rootPath: "C:/host/shared-with-me/" + record.label,
      attachmentId,
    }),
  };
  const engine = new VersionedLoopbackEngine();
  const engineId = mounted ? "mount-store" : "host";
  engine.seedTextFile({
    workspace: engineId,
    path: "docs/renamed.md",
    objectId: token,
    text: "source",
  });
  const adapter = new VersionedLiveAdapter(
    { close() {}, sendRequest: (request) => engine.sendRequest(request) },
    engineId,
    { workspaceId: engineId },
  );
  const original = adapter.resolveFiles.bind(adapter);
  const resolveFiles = vi.spyOn(adapter, "resolveFiles").mockImplementation(async (input) => {
    const result = await original(input);
    duringResolve();
    return result;
  });
  const scopes = createReceivedFileReferenceScopes(deps);
  const resolve = createEngineFileResolver<typeof workspace>(
    async (_ws, work) => work(adapter, () => undefined),
    scopes,
  );
  const record = () => (mounted ? registry.shareMounts[0]! : registry.shareView!);
  return {
    deps,
    scopes,
    resolve,
    resolveFiles,
    record,
    refs: workspaceFileRefs({ ...workspace, shareView: view }, token),
    during(work: () => void) {
      duringResolve = work;
    },
    changeCredentials(value: typeof credentials) {
      credentials = value;
    },
  };
}

it.each(["account", "ended"])("does not admit a projection with %s", async (kind) => {
  const h = harness();
  if (kind === "account")
    h.changeCredentials({ userId: "stranger", relayUrl: "https://relay.example" });
  if (kind === "ended") h.record().ended = true;
  expect(await h.scopes(workspace)).toEqual([]);
  expect(await h.resolve(workspace, h.refs)).toEqual([{ status: "absent" }]);
  expect(h.resolveFiles).not.toHaveBeenCalled();
});

it("admits matching accounts and normalized relay origins and prefixes mount paths", async () => {
  const h = harness(true);
  const scopes = await h.scopes(workspace);
  expect(scopes[0]).toMatchObject({
    workspace: { workspaceId: "mount-store" },
    pin,
    selector,
    pathPrefix: "shared-with-me/alex/",
  });
  expect(await h.resolve(workspace, h.refs)).toEqual([
    { status: "found", objectId: token, path: "shared-with-me/alex/docs/renamed.md" },
  ]);
});

it("fences a production scope when its selector changes during resolution", async () => {
  const h = harness(true);
  h.during(() => {
    h.record().grantedSelector = { ...selector, paths: ["other"] };
  });
  await expect(h.resolve(workspace, h.refs)).rejects.toThrow("The shared file session changed.");
});

it("rejects a replaced caller attachment before loading credentials", async () => {
  const h = harness();
  expect(await h.scopes({ ...workspace, attachmentId: Symbol("old") })).toEqual([]);
  expect(h.deps.warmCredentials).not.toHaveBeenCalled();
});
