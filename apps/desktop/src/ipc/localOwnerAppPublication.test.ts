import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import { prepareLocalAppPublication, readLocalAppSource } from "../workspaces/ownerAppPublication";
import { parseAppExternalDeclaration } from "@dohc/security-contract/app-external";
import {
  createLocalOwnerAppPublicationHandler,
  localOwnerCliCaller,
  localReview,
} from "./localOwnerAppPublication";
import { createLocalDatasetHost, type LocalDatasetHost } from "../workspaces/localDatasetHost";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTestScratch } from "../workspaces/testTemp";
import { createLocalStagedApps } from "../workspaces/localStagedApps";
import { JournalError } from "@dohc/app-backend-runtime/journal";

vi.mock("../workspaces/ownerAppPublication", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../workspaces/ownerAppPublication")>();
  return {
    ...actual,
    prepareLocalAppPublication: vi.fn(),
    readLocalAppSource: vi.fn(),
  };
});
vi.mock("../workspaces/localStagedApps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../workspaces/localStagedApps")>();
  return { ...actual, createLocalStagedApps: vi.fn(actual.createLocalStagedApps) };
});
const hash = "a".repeat(64);
const capability = {
  kind: "dataset" as const,
  name: "Orders",
  datasetId: "00000000-0000-4000-8000-000000000001",
  revision: 1,
  revisionSha256: hash,
  operationIds: ["00000000-0000-4000-8000-000000000002"],
  operations: [
    {
      operationId: "00000000-0000-4000-8000-000000000002",
      name: "list",
      access: "owner" as const,
      readOnly: true,
    },
  ],
};
const candidate: AppPublicationCandidate = {
  appRoot: "app",
  entryPath: "app/main.ts",
  packageMap: {},
  versionId: "main",
  sourceRevision: hash,
  sourceDigest: hash,
  dependencyLockDigest: hash,
  bundleDigest: hash,
  buildDigest: hash,
  compilerIdentity: { recipe: "test", version: "test", binarySha256: hash },
  inputs: [{ path: "app/main.ts", sha256: hash, byteLength: 1 }],
  dependencies: ["app/main.ts"],
  files: [],
  capabilities: [capability],
};
const versionAdapter = (active: string | null = null) =>
  ({
    getActiveVersion: async () => (active ? { id: active } : null),
    listVersions: async () => [{ id: "main" }, ...(active ? [{ id: active }] : [])],
  }) as never;
function harness(active: string | null = null) {
  const controller = new AbortController();
  const workspace = { workspaceId: "w" };
  const operation = {
    workspace,
    signal: controller.signal,
    scope: "session-1",
    assertCurrent: vi.fn(),
  };
  const activate = vi.fn(async () => ({
    publicationId: hash,
    authorityRevision: 1,
    capability,
    active: true,
    revision: 1,
  }));
  const has = vi.fn((_publicationId: string) => true);
  const withdraw = vi.fn(
    async (
      publicationId: string,
      expected: number,
    ): Promise<{
      kind: "withdrawn" | "withdrawalUnconfirmed";
      publicationId: string;
      authorityRevision: number;
      unresolvedCreates?: number;
    }> => ({ kind: "withdrawn", publicationId, authorityRevision: expected + 1 }),
  );
  const list = vi.fn(() => [
    {
      publicationId: hash,
      authorityRevision: 1,
      appRoot: "app",
      sourceRevision: hash,
      datasetCapability: capability,
      approved: true,
      active: true,
      versionId: "main",
    },
  ]);
  const local = {
    apps: { activate, has, withdraw, list, approval: () => ({ revision: 0, active: null }) },
  } as unknown as Pick<LocalDatasetHost, "apps">;
  const datasetForWorkspace = vi.fn(async () => local);
  const launchLocalDataset = vi.fn(async () => "http://127.0.0.1:43211/bootstrap#handoff");
  const flushCapture = vi.fn(async () => ({ deferredWrites: ["app/draft.ts"] }));
  const compile = vi.fn();
  const handler = createLocalOwnerAppPublicationHandler({
    datasetForWorkspace,
    approvedArtifacts: vi.fn(),
    launchLocalDataset,
    flushCapture,
    withAdapter: async (_workspace, work) => work(versionAdapter(active)),
    compile,
  });
  vi.mocked(prepareLocalAppPublication).mockResolvedValue({
    candidate,
    files: [],
    likelySecrets: [],
  });
  const prepare = async () => {
    const result = await handler(
      { action: "prepareLocal", workspaceId: "w", appRoot: "app" },
      "caller",
      operation,
      null,
      true,
    );
    if (result?.kind !== "prepared") throw new Error("Expected preparation.");
    return result;
  };
  return {
    switchVersion: (version: string | null) => {
      active = version;
    },
    compile,
    controller,
    operation,
    activate,
    has,
    withdraw,
    list,
    datasetForWorkspace,
    flushCapture,
    launchLocalDataset,
    handler,
    prepare,
  };
}
afterEach(() => vi.clearAllMocks());
describe("local app versions", () => {
  it("refuses a version the workspace does not have", async () => {
    const h = harness("feature");
    await expect(
      h.handler(
        { action: "listLocal", workspaceId: "w", appRoot: "app", versionId: "gone" },
        "caller",
        h.operation,
      ),
    ).rejects.toThrow("dohc could not find this version.");
    expect(h.datasetForWorkspace).not.toHaveBeenCalled();
  });
  it("refuses staging Collection changes away from Main", async () => {
    const h = harness("feature");
    await expect(
      h.handler({ action: "stage", workspaceId: "w", appRoot: "app" }, "caller", h.operation),
    ).rejects.toThrow(
      "Collection schema and rule changes can only be approved on Main. Merge this version into Main first.",
    );
  });
});
describe("local app publication review", () => {
  it("allows an explicit inspection while a widget is checking that same app", async () => {
    const h = harness();
    const inspect = () =>
      h.handler(
        { action: "prepareLocal", workspaceId: "w", appRoot: "app", opening: "inspect" },
        "caller",
        h.operation,
        null,
        true,
      );
    const results = await Promise.all([inspect(), inspect()]);
    expect(results.map((r) => r?.kind)).toEqual(["openingAccess", "openingAccess"]);
    expect(h.activate).not.toHaveBeenCalled();
  });
  it("only opens the exact standalone page from the owning window on Main", async () => {
    const h = harness();
    const page = {
      ...candidate,
      entryPath: "app/index.html",
      inputs: [{ path: "app/index.html", sha256: hash, byteLength: 1 }],
      capabilities: [],
    };
    const operation = { ...h.operation, workspace: { workspaceId: "w", rootPath: "unused" } };
    const request = {
      action: "prepareLocal",
      workspaceId: "w",
      appRoot: "app",
      versionId: "main",
    } as const;
    const inspect = async (app: AppPublicationCandidate = page) => {
      vi.mocked(prepareLocalAppPublication).mockResolvedValue({
        candidate: app,
        files: [],
        likelySecrets: [],
      });
      const result = await h.handler(
        { ...request, opening: "inspect" },
        "caller",
        operation,
        null,
        true,
      );
      if (result?.kind !== "openingAccess") throw Error("Expected access check");
      return { ...request, opening: { direct: result.candidateDigest } };
    };
    vi.mocked(createLocalStagedApps).mockReturnValue({ list: async () => [] } as never);
    const prior = h.list()[0]!;
    h.list.mockReturnValue([]);
    const direct = await inspect();
    const prepare = (input = direct) => h.handler(input, "caller", operation, null, true);
    await expect(h.handler(direct, "caller", operation)).rejects.toThrow("owning home");
    const app = await prepare();
    if (app?.kind !== "prepared") throw Error("Expected direct preparation");
    const approve = (approvalId: string, candidateDigest = direct.opening.direct) =>
      h.handler(
        { action: "approve", workspaceId: "w", approvalId, candidateDigest },
        "caller",
        operation,
        null,
        true,
      );
    await expect(approve(app.approvalId)).resolves.toMatchObject({ kind: "published" });
    expect(h.handler.isDirect(operation.signal, hash, 1)).toBe(true);
    expect(h.handler.isDirect(operation.signal, hash, 2)).toBe(false);
    expect(h.handler.isDirect(new AbortController().signal, hash, 1)).toBe(false);
    expect(h.activate).toHaveBeenCalledWith(
      expect.objectContaining({ candidate: page }),
      operation.signal,
      { agent: null, window: true },
      0,
      undefined,
    );
    const next = await prepare();
    if (next?.kind !== "prepared") throw Error("Expected direct preparation");
    Object.assign(operation.workspace, { pausedRemote: {} });
    await expect(approve(next.approvalId)).rejects.toThrow("App access");
    await expect(prepare()).rejects.toThrow("App access");
    Object.assign(operation.workspace, { pausedRemote: undefined });
    const reviewed = await prepare();
    if (reviewed?.kind !== "prepared") throw Error("Expected direct preparation");
    h.list.mockReturnValue([{ ...prior, approved: false, active: false }]);
    await expect(approve(reviewed.approvalId)).rejects.toThrow("App access");
    h.list.mockReturnValue([]);
    const staged = await prepare();
    if (staged?.kind !== "prepared") throw Error("Expected direct preparation");
    vi.mocked(createLocalStagedApps).mockReturnValueOnce({
      list: async () => [
        {
          stageId: "00000000-0000-4000-8000-000000000009",
          appRoot: "app",
          reviewDigest: hash,
          createdAtMs: 1,
          sourceRevision: hash,
          sourcePaths: ["app/index.html"],
          likelySecrets: [],
          collections: [],
          capabilities: [],
          externalNetwork: true,
        },
      ],
    } as never);
    await expect(approve(staged.approvalId)).rejects.toThrow("App access");
    for (const change of ["version", "digest"]) {
      const result = await prepare();
      if (result?.kind !== "prepared") throw Error("Expected direct preparation");
      if (change === "version") h.switchVersion("draft");
      await expect(
        approve(result.approvalId, change === "version" ? undefined : hash),
      ).rejects.toThrow(change === "version" ? "switch to Main" : "changed");
      h.switchVersion(null);
      await expect(approve(result.approvalId)).resolves.toBeNull();
    }
    h.switchVersion("draft");
    await expect(prepare()).rejects.toThrow("switch to Main");
    h.switchVersion(null);
    await expect(prepare(await inspect({ ...page, capabilities: [capability] }))).rejects.toThrow(
      "App access",
    );
    for (const path of ["app/app.publish.json", "other/page.js"]) {
      await expect(
        prepare(
          await inspect({
            ...page,
            inputs: [...page.inputs, { path, sha256: hash, byteLength: 1 }],
          }),
        ),
      ).rejects.toThrow("App access");
    }
    await inspect({ ...page, sourceRevision: "b".repeat(64) });
    await expect(prepare()).rejects.toThrow("changed");
    expect(h.activate).toHaveBeenCalledTimes(1);
  });
  it("confines a Room opening to the exact lists it created and an unused app root", async () => {
    const h = harness();
    const room = { runId: "run", check: vi.fn(), created: new Map<string, string>() };
    const agent = { kind: "agent", label: null, labelSource: "agent-declared" } as const;
    const prepare = () =>
      h.handler(
        { action: "prepareLocal", workspaceId: "w", appRoot: "app" },
        "room:run",
        h.operation,
        agent,
        false,
        room,
      );
    await expect(prepare()).rejects.toThrow("owner can allow");
    room.created.set(capability.datasetId, "d".repeat(64));
    await expect(prepare()).rejects.toThrow("owner can allow");
    room.created.set(capability.datasetId, capability.revisionSha256);
    const ready = await prepare();
    if (ready?.kind !== "prepared") throw Error("expected preparation");
    const input = {
      action: "approve",
      workspaceId: "w",
      approvalId: ready.approvalId,
      candidateDigest: ready.candidateDigest,
    } as const;
    await expect(h.handler(input, "room:other", h.operation, agent, false, room)).rejects.toThrow(
      "expired",
    );
    expect(h.activate).not.toHaveBeenCalled();
    await h.handler(input, "room:run", h.operation, agent, false, room);
    expect(h.activate).toHaveBeenCalledWith(
      expect.objectContaining({ candidate }),
      h.operation.signal,
      { agent, roomLists: room.created },
      0,
      room.check,
    );
  });
  it("inspects without replacing a pending decision and rejects a substituted app", async () => {
    const h = harness();
    const first = await h.prepare();
    const inspect = async (opening: string) =>
      h.handler(
        { action: "prepareLocal", workspaceId: "w", appRoot: "app", opening },
        "caller",
        h.operation,
        null,
        true,
      );
    const result = await inspect("inspect");
    expect(result).toMatchObject({ kind: "openingAccess", candidateDigest: first.candidateDigest });
    await h.handler(
      { action: "cancel", workspaceId: "w", approvalId: first.approvalId },
      "caller",
      h.operation,
      null,
      true,
    );
    await expect(inspect("b".repeat(64))).rejects.toThrow("changed");
    expect(h.activate).not.toHaveBeenCalled();
  });
  it("offers a doctype edit only for the inspected static Main entry in a private home", async () => {
    const entryPath = "app/index.html";
    const message = "Add <!doctype html> at the start of app/index.html.";
    const inspect = async (
      text: string,
      workspace = {},
      manifest = false,
      active: string | null = null,
    ) => {
      const h = harness(active);
      Object.assign(h.operation.workspace, { rootPath: "/home" }, workspace);
      vi.mocked(prepareLocalAppPublication).mockImplementationOnce(async (_, deps) => {
        const entry = { path: entryPath, bytes: Buffer.from(text), sha256: hash };
        await deps.compile(
          {
            entryPath,
            inputs: manifest ? [entry, { ...entry, path: "app/app.publish.json" }] : [entry],
            bounds: { maxInputFiles: 4, maxInputBytes: 4096, maxOutputBytes: 4096 },
          },
          deps.signal,
        );
        throw new Error("Unreachable");
      });
      h.compile.mockRejectedValueOnce(new Error(message));
      return h.handler(
        {
          action: "prepareLocal",
          workspaceId: "w",
          appRoot: "app",
          versionId: "main",
          opening: "inspect",
        },
        "caller",
        h.operation,
        null,
        true,
      );
    };
    const text = "\uFEFF<title>Garden</title>\r\n";
    await expect(inspect(text)).resolves.toEqual({ kind: "missingDoctype", contentHash: hash });
    for (const other of [
      "<!doctype other>" + text,
      "<!DOCTYPE>" + text,
      "\0" + text,
      "<!--nothing-->",
    ])
      await expect(inspect(other)).rejects.toThrow(message);
    await expect(inspect(text, {}, true)).rejects.toThrow(message);
    await expect(inspect(text, {}, false, "draft")).rejects.toThrow(message);
    for (const workspace of [{ remote: {} }, { pausedRemote: {} }, { shareView: {} }])
      await expect(inspect(text, workspace)).rejects.toThrow(message);
  });

  it("returns a scrubbed inspection failure without approving the app", async () => {
    const h = harness();
    vi.mocked(prepareLocalAppPublication).mockRejectedValueOnce(
      new Error("Fix app/index.html in /tmp/private/project. token=private-value"),
    );
    await expect(
      h.handler(
        { action: "prepareLocal", workspaceId: "w", appRoot: "app", opening: "inspect" },
        "caller",
        h.operation,
        null,
        true,
      ),
    ).rejects.toMatchObject({
      name: "AppInspectionError",
      message: "Fix app/index.html in <path> <redacted>",
    });
    expect(h.activate).not.toHaveBeenCalled();
  });

  it("sends an app with any grant beyond its lists to App access instead of opening it", async () => {
    const h = harness();
    for (const grant of [
      { external: [{ name: "count" }] },
      { workSummary: true },
      { agent: true },
      { signIn: true },
    ]) {
      vi.mocked(prepareLocalAppPublication).mockResolvedValueOnce({
        candidate: { ...candidate, ...grant } as AppPublicationCandidate,
        files: [],
        likelySecrets: [],
      });
      await expect(
        h.handler(
          { action: "prepareLocal", workspaceId: "w", appRoot: "app", opening: "inspect" },
          "caller",
          h.operation,
          null,
          true,
        ),
      ).rejects.toThrow("Open App access to choose what this app can use.");
    }
    expect(h.activate).not.toHaveBeenCalled();
  });
  it("captures before approval and activates the captured bundle without remote credentials", async () => {
    const h = harness();
    const review = await h.prepare();
    expect(review.local).toBe(true);
    expect(h.activate).not.toHaveBeenCalled();
    expect(
      await h.handler(
        {
          action: "approve",
          workspaceId: "w",
          approvalId: review.approvalId,
          candidateDigest: review.candidateDigest,
        },
        "caller",
        h.operation,
      ),
    ).toEqual({ kind: "published", publicationId: hash, authorityRevision: 1, local: true });
    expect(h.activate).toHaveBeenCalledWith(
      { candidate, files: [], likelySecrets: [] },
      h.controller.signal,
      { agent: null },
    );
    expect(
      await h.handler(
        {
          action: "approve",
          workspaceId: "w",
          approvalId: review.approvalId,
          candidateDigest: review.candidateDigest,
        },
        "caller",
        h.operation,
      ),
    ).toBeNull();
  });
  it.each(["digest", "caller", "session", "abort"])(
    "refuses changed %s before local activation",
    async (kind) => {
      const h = harness();
      const review = await h.prepare();
      if (kind === "session") h.operation.scope = "session-2";
      if (kind === "abort") h.controller.abort();
      await expect(
        h.handler(
          {
            action: "approve",
            workspaceId: "w",
            approvalId: review.approvalId,
            candidateDigest: kind === "digest" ? "b".repeat(64) : review.candidateDigest,
          },
          kind === "caller" ? "other" : "caller",
          h.operation,
        ),
      ).rejects.toThrow();
      expect(h.activate).not.toHaveBeenCalled();
      h.controller.abort();
    },
  );
  it("shows an app's outside calls for review here, and refuses them to the CLI", async () => {
    const h = harness(),
      [usage] = parseAppExternalDeclaration({
        usage: {
          method: "GET",
          url: "https://api.example.com/usage",
          secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
        },
      }),
      calling = { ...candidate, capabilities: [], external: [usage!] };
    vi.mocked(prepareLocalAppPublication).mockResolvedValue({
      candidate: calling,
      files: [],
      likelySecrets: [],
    });
    await expect(h.prepare()).resolves.toMatchObject({ external: [usage] });
    await expect(
      h.handler(
        { action: "prepareLocal", workspaceId: "w", appRoot: "app" },
        localOwnerCliCaller("w"),
        h.operation,
      ),
    ).rejects.toThrow("Approve it in the dohc window");
  });

  it("shows the work summary for review here, and refuses it to the CLI", async () => {
    const h = harness();
    vi.mocked(prepareLocalAppPublication).mockResolvedValue({
      candidate: { ...candidate, workSummary: true },
      files: [],
      likelySecrets: [],
    });
    await expect(h.prepare()).resolves.toMatchObject({ workSummary: true });
    // Only the window's registration says it is the window; the CLI and any other caller are refused.
    for (const caller of [localOwnerCliCaller("w"), "another-caller"])
      await expect(
        h.handler(
          { action: "prepareLocal", workspaceId: "w", appRoot: "app" },
          caller,
          h.operation,
        ),
      ).rejects.toThrow("reads the daily work summary. Approve it in the dohc window");
  });

  it("answers an app's review state from its approval and its source after flushing waiting edits, without preparing it", async () => {
    const h = harness();
    vi.mocked(readLocalAppSource).mockResolvedValue({
      datasets: [],
      sourceRevision: hash,
      sourcePaths: ["app/main.ts"],
    });
    const [approval] = h.list();
    expect(
      await h.handler(
        { action: "checkLocal", workspaceId: "w", appRoot: "app" },
        "caller",
        h.operation,
      ),
    ).toEqual({
      kind: "localChecked",
      appRoot: "app",
      review: "approved",
      approval,
      ended: [],
      source: { sourceRevision: hash, sourcePaths: ["app/main.ts"] },
    });
    expect(h.flushCapture).toHaveBeenCalledWith(h.operation.workspace);
    expect(readLocalAppSource).toHaveBeenCalledWith(
      { workspaceId: "w", appRoot: "app", versionId: "main" },
      expect.objectContaining({ signal: h.controller.signal, deferredWrites: ["app/draft.ts"] }),
    );
    expect(prepareLocalAppPublication).not.toHaveBeenCalled();
  });
  it.each([
    [null, null, "unapproved"],
    [null, "b", "unapproved"],
    ["a", null, "unchecked"],
    ["a", "a", "approved"],
    ["a", "b", "changed"],
  ] as const)("calls approval %s with source %s %s", (approved, source, review) => {
    const revision = (value: string | null) => (value ? { sourceRevision: value } : null);
    expect(localReview(revision(approved), revision(source))).toBe(review);
  });
  it("keeps the approval and says why when the source can't be read", async () => {
    const h = harness();
    vi.mocked(readLocalAppSource).mockRejectedValue(
      new Error("app/main.ts is waiting to be saved."),
    );
    expect(
      await h.handler(
        { action: "checkLocal", workspaceId: "w", appRoot: "app" },
        "caller",
        h.operation,
      ),
    ).toMatchObject({
      review: "unchecked",
      approval: h.list()[0],
      sourceError: "dohc could not read this app's source. app/main.ts is waiting to be saved.",
    });
    h.flushCapture.mockRejectedValueOnce(new Error());
    expect(
      await h.handler(
        { action: "checkLocal", workspaceId: "w", appRoot: "app" },
        "caller",
        h.operation,
      ),
    ).toMatchObject({ review: "unchecked", sourceError: "dohc could not read this app's source." });
  });
  it("reads no source for an app with no approval here when asked to read it only if approved", async () => {
    const h = harness();
    const ended = { ...h.list()[0]!, approved: false, active: false };
    h.list.mockReturnValue([ended]);
    expect(
      await h.handler(
        { action: "checkLocal", workspaceId: "w", appRoot: "app", sourceIfApproved: true },
        "caller",
        h.operation,
      ),
    ).toEqual({
      kind: "localChecked",
      appRoot: "app",
      review: "unapproved",
      approval: null,
      ended: [ended],
    });
    expect(h.flushCapture).not.toHaveBeenCalled();
    expect(readLocalAppSource).not.toHaveBeenCalled();
  });
  it("answers with the staged review that waits on Main", async () => {
    const h = harness();
    vi.mocked(readLocalAppSource).mockResolvedValue({
      datasets: [],
      sourceRevision: hash,
      sourcePaths: ["app/main.ts"],
    });
    const stage = {
      stageId: "00000000-0000-4000-8000-000000000009",
      appRoot: "app",
      reviewDigest: hash,
      createdAtMs: 1,
      sourceRevision: hash,
      sourcePaths: ["app/main.ts"],
      likelySecrets: [],
      collections: [],
      capabilities: [],
      externalNetwork: true as const,
    };
    vi.mocked(createLocalStagedApps).mockReturnValueOnce({ list: async () => [stage] } as never);
    const operation = { ...h.operation, workspace: { workspaceId: "w", rootPath: "unused" } };
    expect(
      await h.handler(
        { action: "checkLocal", workspaceId: "w", appRoot: "app" },
        "caller",
        operation,
      ),
    ).toMatchObject({ review: "approved", staged: stage });
  });
  it("answers a first review of an app whose Collection is new with the staged review that creates it", async () => {
    const h = harness();
    const stage = {
      stageId: "00000000-0000-4000-8000-000000000009",
      appRoot: "app",
      reviewDigest: hash,
      createdAtMs: 1,
      sourceRevision: hash,
      sourcePaths: ["app/main.ts"],
      likelySecrets: [],
      collections: [],
      capabilities: [],
      externalNetwork: true as const,
    };
    vi.mocked(prepareLocalAppPublication).mockImplementation(async (_input, deps) => {
      await deps.resolveDatasetRevision!({ datasetId: capability.datasetId } as never);
      throw new Error("Expected the Collection lookup to fail.");
    });
    const notSetUp = new JournalError("conflict", "This Collection is not set up yet.");
    const approvedArtifacts = vi.fn(async () => {
      throw notSetUp;
    });
    const stageApp = vi.fn(async () => stage);
    vi.mocked(createLocalStagedApps).mockReturnValue({ stage: stageApp } as never);
    const handler = createLocalOwnerAppPublicationHandler({
      datasetForWorkspace: h.datasetForWorkspace,
      approvedArtifacts,
      launchLocalDataset: h.launchLocalDataset,
      flushCapture: h.flushCapture,
      withAdapter: async (_workspace, work) => work(versionAdapter()),
      compile: vi.fn(),
    });
    const prepareLocal = { action: "prepareLocal", workspaceId: "w", appRoot: "app" } as const;
    const rooted = { ...h.operation, workspace: { workspaceId: "w", rootPath: "unused" } };
    await expect(
      handler({ ...prepareLocal, opening: "inspect" }, "caller", rooted, null, true),
    ).rejects.toBe(notSetUp);
    expect(stageApp).not.toHaveBeenCalled();
    expect(await handler(prepareLocal, "caller", rooted, null, true)).toEqual({
      kind: "staged",
      stage,
    });
    expect(stageApp).toHaveBeenCalledOnce();
    // Without a workspace folder to keep a staged review in, the error stands.
    await expect(handler(prepareLocal, "caller", h.operation, null, true)).rejects.toBe(notSetUp);
    expect(stageApp).toHaveBeenCalledOnce();
  });
  it("reads no staged review for a Personal app", async () => {
    const h = harness();
    vi.mocked(readLocalAppSource).mockResolvedValue({
      datasets: [],
      sourceRevision: hash,
      sourcePaths: ["app/main.ts"],
    });
    const datasetForWorkspace = vi.fn(h.datasetForWorkspace);
    const handler = createLocalOwnerAppPublicationHandler({
      datasetForWorkspace,
      appSource: (_workspace, adapter) => adapter,
      flushCapture: h.flushCapture,
      withAdapter: async (_workspace, work) => work(versionAdapter()),
      compile: vi.fn(),
    });
    const operation = { ...h.operation, workspace: { workspaceId: "w", rootPath: "unused" } };
    expect(
      await handler(
        { action: "checkLocal", workspaceId: "w", appRoot: "app" },
        "caller",
        operation,
      ),
    ).toMatchObject({ review: "approved" });
    expect(datasetForWorkspace).toHaveBeenCalledOnce();
  });
  it("reads no staged review on a version other than Main", async () => {
    const h = harness("feature");
    vi.mocked(readLocalAppSource).mockResolvedValue({
      datasets: [],
      sourceRevision: hash,
      sourcePaths: ["app/main.ts"],
    });
    const operation = { ...h.operation, workspace: { workspaceId: "w", rootPath: "unused" } };
    await h.handler(
      { action: "checkLocal", workspaceId: "w", appRoot: "app" },
      "caller",
      operation,
    );
    expect(h.datasetForWorkspace).toHaveBeenCalledOnce();
  });
  it("refuses to answer when it can't read the staged reviews", async () => {
    const h = harness();
    h.datasetForWorkspace.mockImplementationOnce(h.datasetForWorkspace.getMockImplementation()!);
    h.datasetForWorkspace.mockRejectedValueOnce(new Error("The Collections are closed."));
    const operation = { ...h.operation, workspace: { workspaceId: "w", rootPath: "unused" } };
    await expect(
      h.handler({ action: "checkLocal", workspaceId: "w", appRoot: "app" }, "caller", operation),
    ).rejects.toThrow("The Collections are closed.");
    expect(h.flushCapture).not.toHaveBeenCalled();
  });
  it.each(["shared-with-me/app", "../app", ".dohc/app"])(
    "refuses to read the source of %s, which is outside the workspace's own files",
    async (appRoot) => {
      const h = harness();
      await expect(
        h.handler({ action: "checkLocal", workspaceId: "w", appRoot }, "caller", h.operation),
      ).rejects.toThrow("Choose an app in your workspace.");
      await expect(
        h.handler({ action: "listLocal", workspaceId: "w", appRoot }, "caller", h.operation),
      ).rejects.toThrow("Choose an app in your workspace.");
      expect(h.flushCapture).not.toHaveBeenCalled();
      expect(readLocalAppSource).not.toHaveBeenCalled();
    },
  );
  it("refuses a failed source read after its operation ended instead of answering with it", async () => {
    const h = harness();
    vi.mocked(readLocalAppSource).mockImplementation(async () => {
      h.controller.abort();
      throw new Error("The read stopped.");
    });
    await expect(
      h.handler({ action: "checkLocal", workspaceId: "w", appRoot: "app" }, "caller", h.operation),
    ).rejects.toThrow();
  });
  it("launches only a loopback approved publication and refuses a late result", async () => {
    const h = harness();
    const request = { action: "launchLocal" as const, workspaceId: "w", publicationId: hash };
    expect(await h.handler(request, "caller", h.operation)).toEqual({
      kind: "localLaunched",
      publicationId: hash,
      url: "http://127.0.0.1:43211/bootstrap#handoff",
    });
    expect(h.launchLocalDataset).toHaveBeenCalledWith(
      h.operation.workspace,
      hash,
      h.controller.signal,
    );
    h.launchLocalDataset.mockResolvedValueOnce("https://outside.example/app");
    await expect(h.handler(request, "caller", h.operation)).rejects.toThrow(/invalid address/);
    h.launchLocalDataset.mockImplementationOnce(async () => {
      h.controller.abort();
      return "http://127.0.0.1:43211/bootstrap#handoff";
    });
    await expect(h.handler(request, "caller", h.operation)).rejects.toThrow();
  });
});

describe("local apps in a workspace whose Collections another computer keeps", () => {
  it("lists, launches, approves and withdraws nothing, says which computer keeps them, and opens no store", async () => {
    const root = await createTestScratch("dohc-local-apps-holder-");
    await mkdir(join(root, ".dohc"));
    await writeFile(
      join(root, ".dohc", "collections.json"),
      JSON.stringify({
        version: 1,
        workspaceId: "w",
        installId: "install-laptop",
        label: "Laptop",
        storeId: null,
      }),
    );
    const datasetForWorkspace = () =>
      createLocalDatasetHost({
        workspaceId: "w",
        workspaceRoot: root,
        localPersonId: () => "person-local",
        holder: {
          here: () => ({ installId: "install-here", label: "Studio" }),
          required: () => true,
        },
      });
    const h = harness();
    h.datasetForWorkspace.mockImplementation(
      datasetForWorkspace as unknown as typeof h.datasetForWorkspace,
    );
    const review = await h.prepare();
    const words =
      "These Collections are on Laptop. Open this workspace there to use them, or to move them to a server.";
    for (const request of [
      { action: "listLocal", workspaceId: "w", appRoot: "app" },
      { action: "launchLocal", workspaceId: "w", publicationId: hash },
      {
        action: "approve",
        workspaceId: "w",
        approvalId: review.approvalId,
        candidateDigest: review.candidateDigest,
      },
      { action: "withdraw", workspaceId: "w", publicationId: hash, expectedAuthorityRevision: 1 },
      {
        action: "revokeCollection",
        workspaceId: "w",
        publicationId: hash,
        expectedAuthorityRevision: 1,
      },
    ] as const)
      await expect(h.handler(request, "caller", h.operation), request.action).rejects.toThrow(
        words,
      );
    expect(h.activate).not.toHaveBeenCalled();
    expect(await readdir(join(root, ".dohc"))).toEqual(["collections.json"]);
  });

  it("rejects local rollback review and approval while a non-Main version is active", async () => {
    const historyId = "d".repeat(64);
    let activeVersion: { id: string } | null = { id: "v-draft" };
    const activate = vi.fn();
    const h = harness();
    const handler = createLocalOwnerAppPublicationHandler({
      datasetForWorkspace: vi.fn(
        async () =>
          ({
            apps: {
              activate,
              approval: () => ({ revision: 2, active: null }),
              has: vi.fn(() => false),
              withdraw: vi.fn(),
              list: vi.fn(() => []),
              history: vi.fn(() => []),
              readHistory: vi.fn(() => ({
                row: {
                  publicationId: historyId,
                  appRoot: "app",
                  sourceRevision: hash,
                  savedAtMs: 1_700_000_000_000,
                },
                prepared: {
                  candidate: {
                    ...candidate,
                    capabilities: [],
                    files: [
                      {
                        path: "bundle.js",
                        sha256: hash,
                        byteLength: 1,
                        contentType: "text/javascript; charset=utf-8",
                      },
                    ],
                  },
                  files: [],
                },
                rootRevision: 2,
              })),
            },
          }) as unknown as Pick<LocalDatasetHost, "apps">,
      ),
      approvedArtifacts: vi.fn(),
      launchLocalDataset: h.launchLocalDataset,
      flushCapture: vi.fn(async () => ({ deferredWrites: [] })),
      withAdapter: async (_workspace, work) =>
        work({
          getActiveVersion: async () => activeVersion,
          listVersions: async () => [{ id: "main" }, { id: "v-draft" }],
        } as never),
      compile: vi.fn(),
    });

    await expect(
      handler(
        { action: "reviewReactivation", workspaceId: "w", publicationId: historyId },
        "caller",
        h.operation,
      ),
    ).rejects.toThrow(
      "To restore an earlier app version, ask your agent to switch to Main, or run dohc version switch main.",
    );

    activeVersion = null;
    const prepared = await handler(
      { action: "reviewReactivation", workspaceId: "w", publicationId: historyId },
      "caller",
      h.operation,
    );
    expect(prepared?.kind).toBe("prepared");
    if (prepared?.kind !== "prepared") throw new Error("expected prepared");

    activeVersion = { id: "v-draft" };
    await expect(
      handler(
        {
          action: "approve",
          workspaceId: "w",
          approvalId: prepared.approvalId,
          candidateDigest: prepared.candidateDigest,
        },
        "caller",
        h.operation,
      ),
    ).rejects.toThrow(
      "To restore an earlier app version, ask your agent to switch to Main, or run dohc version switch main.",
    );
    expect(activate).not.toHaveBeenCalled();
  });
});
