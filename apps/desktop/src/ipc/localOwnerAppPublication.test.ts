import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { prepareLocalAppPublication, readLocalAppSource } from "../workspaces/ownerAppPublication";
import { parseAppExternalDeclaration } from "@dohc/security-contract/app-external";
import {
  createLocalOwnerAppPublicationHandler,
  localOwnerCliCaller,
} from "./localOwnerAppPublication";
import { createLocalDatasetHost, type LocalDatasetHost } from "../workspaces/localDatasetHost";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTestScratch } from "../workspaces/testTemp";

vi.mock("../workspaces/ownerAppPublication", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../workspaces/ownerAppPublication")>();
  return {
    ...actual,
    prepareLocalAppPublication: vi.fn(),
    readLocalAppSource: vi.fn(),
  };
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
  const local = {
    apps: {
      activate,
      has,
      withdraw,
      list: vi.fn(() => [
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
      ]),
    },
  } as unknown as Pick<LocalDatasetHost, "apps">;
  const datasetForWorkspace = vi.fn(async () => local);
  const launchLocalDataset = vi.fn(async () => "http://127.0.0.1:43211/bootstrap#handoff");
  const flushCapture = vi.fn(async () => ({ deferredWrites: ["app/draft.ts"] }));
  const handler = createLocalOwnerAppPublicationHandler({
    datasetForWorkspace,
    approvedArtifacts: vi.fn(),
    launchLocalDataset,
    flushCapture,
    withAdapter: async (_workspace, work) => work(versionAdapter(active)),
    compile: vi.fn(),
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
    controller,
    operation,
    activate,
    has,
    withdraw,
    datasetForWorkspace,
    flushCapture,
    launchLocalDataset,
    handler,
    prepare,
  };
}
afterEach(() => vi.clearAllMocks());
describe("local app versions", () => {
  it("prepares the active version unless the request names one", async () => {
    const h = harness("feature");
    await h.prepare();
    expect(vi.mocked(prepareLocalAppPublication).mock.calls[0]![0]).toMatchObject({
      versionId: "feature",
    });
    await h.handler(
      { action: "prepareLocal", workspaceId: "w", appRoot: "app", versionId: "main" },
      "caller",
      h.operation,
    );
    expect(vi.mocked(prepareLocalAppPublication).mock.calls[1]![0]).toMatchObject({
      versionId: "main",
    });
  });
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
  it("lists only the named version's approvals", async () => {
    const h = harness("feature");
    await h.handler(
      { action: "listLocal", workspaceId: "w", appRoot: "app" },
      "caller",
      h.operation,
    );
    const local = await h.datasetForWorkspace.mock.results[0]!.value;
    expect(local.apps.list).toHaveBeenCalledWith("app", "feature");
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
  it("forwards parsed agent approval provenance into local activation", async () => {
    const h = harness(),
      review = await h.prepare();
    const agent = { kind: "agent", label: "Builder", labelSource: "agent-declared" } as const;
    await h.handler(
      {
        action: "approve",
        workspaceId: "w",
        approvalId: review.approvalId,
        candidateDigest: review.candidateDigest,
      },
      "caller",
      h.operation,
      agent,
    );
    expect(h.activate).toHaveBeenCalledWith(
      { candidate, files: [], likelySecrets: [] },
      h.controller.signal,
      agent,
    );
  });
  it("lets the reviewing window preview its candidate and still approve it", async () => {
    const h = harness();
    const review = await h.prepare();
    const peek = (callerKey = "caller", scope = "session-1", digest = review.candidateDigest) =>
      h.handler.peek(review.approvalId, callerKey, scope, digest, h.controller.signal);
    expect(peek()).toEqual({ candidate, files: [], likelySecrets: [] });
    expect(peek().candidate).toBe(candidate);
    expect(() => peek("other-window")).toThrow("This local app preparation expired.");
    expect(() => peek("caller", "session-2")).toThrow("This local app preparation expired.");
    expect(() => peek("caller", "session-1", "b".repeat(64))).toThrow(
      "The app candidate changed. Review it again.",
    );
    expect(() =>
      h.handler.peek(
        review.approvalId,
        "caller",
        "session-1",
        review.candidateDigest,
        new AbortController().signal,
      ),
    ).toThrow("This local app preparation expired.");
    await h.handler(
      {
        action: "approve",
        workspaceId: "w",
        approvalId: review.approvalId,
        candidateDigest: review.candidateDigest,
      },
      "caller",
      h.operation,
    );
    expect(h.activate).toHaveBeenCalledTimes(1);
    expect(() => peek()).toThrow("This local app preparation expired.");
  });
  it("stops previewing a candidate once its window's session ends", async () => {
    const h = harness();
    const review = await h.prepare();
    h.controller.abort();
    expect(() =>
      h.handler.peek(
        review.approvalId,
        "caller",
        "session-1",
        review.candidateDigest,
        h.controller.signal,
      ),
    ).toThrow("This local app preparation expired.");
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
      null,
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
  it("prepares and approves an app that reaches no workspace data, with no capabilities", async () => {
    const h = harness(),
      unconnected = { ...candidate, capabilities: [] };
    vi.mocked(prepareLocalAppPublication).mockResolvedValue({
      candidate: unconnected,
      files: [],
      likelySecrets: [],
    });
    const review = await h.prepare();
    expect(review).toMatchObject({
      kind: "prepared",
      appRoot: "app",
      capabilities: [],
      externalNetwork: true,
      local: true,
    });
    // It counts toward the same limit of 8 preparations awaiting approval.
    const request = { action: "prepareLocal" as const, workspaceId: "w", appRoot: "app" };
    for (const caller of ["b", "c", "d", "e", "f", "g", "h"])
      await h.handler(request, caller, h.operation);
    await expect(h.handler(request, "i", h.operation)).rejects.toThrow(
      /Too many apps await approval/,
    );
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
      { candidate: unconnected, files: [], likelySecrets: [] },
      h.controller.signal,
      null,
    );
  });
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
      ).rejects.toThrow("reads your daily work summary. Approve it in the dohc window");
  });

  it("shows agent messages for review here, and refuses them to the CLI", async () => {
    const h = harness();
    vi.mocked(prepareLocalAppPublication).mockResolvedValue({
      candidate: { ...candidate, agent: true },
      files: [],
      likelySecrets: [],
    });
    await expect(h.prepare()).resolves.toMatchObject({ agent: true });
    for (const caller of [localOwnerCliCaller("w"), "another-caller"])
      await expect(
        h.handler(
          { action: "prepareLocal", workspaceId: "w", appRoot: "app" },
          caller,
          h.operation,
        ),
      ).rejects.toThrow("can send your agent messages. Approve it in the dohc window");
  });

  it("lists local apps without share identities and allows cancellation", async () => {
    const h = harness();
    expect(
      await h.handler(
        { action: "listLocal", workspaceId: "w", appRoot: "app" },
        "caller",
        h.operation,
      ),
    ).toEqual({
      kind: "localListed",
      publications: [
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
      ],
    });
    const review = await h.prepare();
    expect(
      await h.handler(
        { action: "cancel", workspaceId: "w", approvalId: review.approvalId },
        "caller",
        h.operation,
      ),
    ).toEqual({ kind: "cancelled" });
    expect(h.activate).not.toHaveBeenCalled();
  });
  it("reads an app's current source revision after flushing waiting edits, without preparing it", async () => {
    const h = harness();
    vi.mocked(readLocalAppSource).mockResolvedValue({
      sourceRevision: hash,
      sourcePaths: ["app/main.ts"],
    });
    expect(
      await h.handler(
        { action: "checkLocal", workspaceId: "w", appRoot: "app" },
        "caller",
        h.operation,
      ),
    ).toEqual({
      kind: "localChecked",
      appRoot: "app",
      sourceRevision: hash,
      sourcePaths: ["app/main.ts"],
    });
    expect(h.flushCapture).toHaveBeenCalledWith(h.operation.workspace);
    expect(readLocalAppSource).toHaveBeenCalledWith(
      { action: "checkLocal", workspaceId: "w", appRoot: "app", versionId: "main" },
      expect.objectContaining({ signal: h.controller.signal, deferredWrites: ["app/draft.ts"] }),
    );
    expect(prepareLocalAppPublication).not.toHaveBeenCalled();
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
  it("refuses a source revision read after its operation ended", async () => {
    const h = harness();
    vi.mocked(readLocalAppSource).mockImplementation(async () => {
      h.controller.abort();
      return { sourceRevision: hash, sourcePaths: ["app/main.ts"] };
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
  it("prepares and approves a document Collection app on this device", async () => {
    const h = harness();
    const collection = {
      kind: "collection-create" as const,
      collectionPath: "app/responses",
      schemaSha256: hash,
      allowedFields: ["destination"],
      requiredFields: ["destination"],
      readFields: [],
    };
    vi.mocked(prepareLocalAppPublication).mockResolvedValue({
      candidate: { ...candidate, capabilities: [collection] },
      files: [],
      likelySecrets: [],
    });
    const review = await h.prepare();
    expect(review).toMatchObject({ local: true, capabilities: [collection] });
    await h.handler(
      {
        action: "approve",
        workspaceId: "w",
        approvalId: review.approvalId,
        candidateDigest: review.candidateDigest,
      },
      "caller",
      h.operation,
    );
    expect(h.activate).toHaveBeenCalledWith(
      { candidate: { ...candidate, capabilities: [collection] }, files: [], likelySecrets: [] },
      h.controller.signal,
      null,
    );
  });
  it("keeps an unconfirmed local withdrawal distinct and revokes only local apps here", async () => {
    const h = harness();
    const request = { workspaceId: "w", publicationId: hash, expectedAuthorityRevision: 3 };
    expect(
      await h.handler({ action: "revokeCollection", ...request }, "caller", h.operation),
    ).toEqual({ kind: "collectionRevoked", publicationId: hash, authorityRevision: 4 });
    h.withdraw.mockResolvedValue({
      kind: "withdrawalUnconfirmed",
      publicationId: hash,
      authorityRevision: 4,
      unresolvedCreates: 2,
    });
    for (const action of ["withdraw", "revokeCollection"] as const)
      expect(await h.handler({ action, ...request }, "caller", h.operation)).toEqual({
        kind: "withdrawalUnconfirmed",
        publicationId: hash,
        authorityRevision: 4,
        unresolvedCreates: 2,
      });
    h.has.mockReturnValue(false);
    for (const action of ["withdraw", "revokeCollection"] as const)
      expect(await h.handler({ action, ...request }, "caller", h.operation)).toBeNull();
    expect(h.withdraw).toHaveBeenCalledTimes(3);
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

  it("dispatches verifyFrontend locally and refuses when verifier dependency is absent", async () => {
    const h = harness();
    await expect(
      h.handler(
        { action: "verifyFrontend", workspaceId: "w", appRoot: "app" },
        "caller",
        h.operation,
      ),
    ).rejects.toThrow("App frontend verification is unavailable.");

    const verifyFrontend = vi.fn(async () => ({
      kind: "frontendVerified" as const,
      ok: true,
      stage: "complete" as const,
      target: { kind: "candidate" as const, appRoot: "app", sourceRevision: hash },
      startupOk: true,
      stepsOk: true,
      handshake: { delivered: true, messageCount: 0 },
      brokerCalls: [],
      steps: [],
      diagnostics: [],
      externalRequestsBlocked: 0,
    }));
    const wired = createLocalOwnerAppPublicationHandler({
      datasetForWorkspace: h.datasetForWorkspace,
      approvedArtifacts: vi.fn(),
      launchLocalDataset: h.launchLocalDataset,
      flushCapture: h.flushCapture,
      withAdapter: async (_workspace, work) => work(versionAdapter()),
      compile: vi.fn(),
      verifyFrontend,
    });
    const out = await wired(
      { action: "verifyFrontend", workspaceId: "w", publicationId: hash },
      "caller",
      h.operation,
    );
    expect(out).toMatchObject({ kind: "frontendVerified", ok: true });
    expect(verifyFrontend).toHaveBeenCalledTimes(1);
  });

  it("keeps a paused app's local candidate when another app prepares and cancels for the same caller", async () => {
    const h = harness();
    vi.mocked(prepareLocalAppPublication).mockImplementation(async (input) => ({
      candidate: {
        ...candidate,
        appRoot: input.appRoot,
        sourceRevision: hash,
        capabilities: [],
      },
      files: [],
      likelySecrets: [],
    }));
    const prepareRoot = async (appRoot: string) => {
      const out = await h.handler(
        { action: "prepareLocal", workspaceId: "w", appRoot },
        "caller",
        h.operation,
      );
      if (!out || out.kind !== "prepared") throw new Error(`expected prepared for ${appRoot}`);
      return out;
    };
    const approveReview = (review: Awaited<ReturnType<typeof prepareRoot>>, caller = "caller") =>
      h.handler(
        {
          action: "approve",
          workspaceId: "w",
          approvalId: review.approvalId,
          candidateDigest: review.candidateDigest,
        },
        caller,
        h.operation,
      );

    const trip = await prepareRoot("app");
    const budget = await prepareRoot("budget");
    await h.handler(
      { action: "cancel", workspaceId: "w", approvalId: budget.approvalId },
      "caller",
      h.operation,
    );
    await expect(approveReview(trip, "other")).rejects.toThrow();
    expect(await approveReview(trip)).toEqual({
      kind: "published",
      publicationId: hash,
      authorityRevision: 1,
      local: true,
    });

    const first = await prepareRoot("app");
    const replaced = await prepareRoot("app");
    expect(await approveReview(first)).toBeNull();
    const second = await prepareRoot("budget");
    const third = await prepareRoot("third");
    expect(await approveReview(replaced)).toBeNull();
    expect(await approveReview(second)).toMatchObject({ kind: "published", local: true });
    expect(await approveReview(third)).toMatchObject({ kind: "published", local: true });
  });

  it("lists Main history, re-binds compatible Collection updates on reviewReactivation, rejects incompatible rules and CLI external apps, and forwards expectedAuthorityRevision", async () => {
    const historyId = "b".repeat(64);
    const oldSourceRev = "c".repeat(64);
    const datasetId = capability.datasetId;
    const opId = capability.operationIds[0]!;
    const tableId = "00000000-0000-4000-8000-000000000003";
    const fieldId = "00000000-0000-4000-8000-000000000004";
    const validFiles = [
      {
        path: "bundle.js",
        sha256: hash,
        byteLength: 1,
        contentType: "text/javascript; charset=utf-8",
      },
    ];
    const makeRevision = (
      name: string,
      operations: Array<{
        operationId: string;
        name: string;
        label: string;
        tableId: string;
        kind: "read" | "create";
        access: "owner" | "link";
        readOnly: boolean;
        fieldIds: string[];
      }>,
    ) =>
      describeDatasetRevision({
        revision: 2,
        definition: {
          formatVersion: 1,
          datasetId,
          name,
          schemaPath: "data/schema.sql",
          operationsPath: "data/operations.js",
          tables: [
            {
              tableId,
              name: "Orders",
              sqlName: "orders",
              primaryKey: "id",
              fields: [
                {
                  fieldId: "00000000-0000-4000-8000-000000000005",
                  name: "ID",
                  sqlColumn: "id",
                  type: "text",
                  required: true,
                  unique: true,
                },
                {
                  fieldId,
                  name: "Title",
                  sqlColumn: "title",
                  type: "text",
                  required: true,
                  unique: false,
                },
              ],
            },
          ],
          operations,
        },
        schemaSql: "CREATE TABLE orders(id TEXT PRIMARY KEY, title TEXT NOT NULL);",
        operationSource: "globalThis.operations = {};",
      });
    const rev2 = makeRevision("Orders Renamed", [
      {
        operationId: opId,
        name: "list",
        label: "List",
        tableId,
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [fieldId],
      },
      {
        operationId: "00000000-0000-4000-8000-000000000009",
        name: "listV2",
        label: "List v2",
        tableId,
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [fieldId],
      },
    ]);
    const historyEntry = {
      publicationId: historyId,
      appRoot: "app",
      sourceRevision: oldSourceRev,
      savedAtMs: 1_700_000_000_000,
    };
    let storedCandidate: AppPublicationCandidate = {
      ...candidate,
      sourceRevision: oldSourceRev,
      files: validFiles,
    };
    const readHistory = vi.fn((id: string) =>
      id === historyId
        ? {
            row: historyEntry,
            prepared: { candidate: storedCandidate, files: [] },
            rootRevision: 4,
          }
        : null,
    );
    const history = vi.fn((appRoot: string, versionId: string) =>
      versionId === "main" && appRoot === "app" ? [historyEntry] : [],
    );
    const activate = vi.fn(async () => ({
      publicationId: historyId,
      authorityRevision: 5,
    }));
    const approvedArtifacts = vi.fn(async () => ({
      revision: rev2,
      schemaSql: "",
      active: true,
    }));
    const h = harness();
    const handler = createLocalOwnerAppPublicationHandler({
      datasetForWorkspace: vi.fn(
        async () =>
          ({
            apps: {
              activate,
              has: vi.fn(() => false),
              withdraw: vi.fn(),
              list: vi.fn(() => []),
              history,
              readHistory,
            },
          }) as unknown as Pick<LocalDatasetHost, "apps">,
      ),
      approvedArtifacts,
      launchLocalDataset: h.launchLocalDataset,
      flushCapture: h.flushCapture,
      withAdapter: async (_workspace, work) =>
        work({
          getActiveVersion: async () => null,
          listVersions: async () => [{ id: "main" }, { id: "feature" }],
        } as never),
      compile: vi.fn(),
    });

    expect(
      await handler(
        { action: "listLocal", workspaceId: "w", appRoot: "app", versionId: "main" },
        "caller",
        h.operation,
      ),
    ).toEqual({ kind: "localListed", publications: [], history: [historyEntry] });
    expect(
      await handler(
        { action: "listLocal", workspaceId: "w", appRoot: "app", versionId: "feature" },
        "caller",
        h.operation,
      ),
    ).toEqual({ kind: "localListed", publications: [] });

    expect(
      await handler(
        { action: "reviewReactivation", workspaceId: "w", publicationId: "9".repeat(64) },
        "caller",
        h.operation,
      ),
    ).toBeNull();

    const reviewed = await handler(
      { action: "reviewReactivation", workspaceId: "w", publicationId: historyId },
      "caller",
      h.operation,
    );
    expect(reviewed).toMatchObject({
      kind: "prepared",
      local: true,
      appRoot: "app",
      sourceRevision: oldSourceRev,
      capabilities: [
        {
          kind: "dataset",
          datasetId,
          name: "Orders Renamed",
          revision: 2,
          revisionSha256: rev2.revisionSha256,
        },
      ],
    });
    if (!reviewed || reviewed.kind !== "prepared") throw new Error("expected prepared");
    await handler(
      {
        action: "approve",
        workspaceId: "w",
        approvalId: reviewed.approvalId,
        candidateDigest: reviewed.candidateDigest,
      },
      "caller",
      h.operation,
    );
    expect(activate).toHaveBeenCalledWith(
      expect.objectContaining({
        candidate: expect.objectContaining({
          capabilities: [
            expect.objectContaining({ revision: 2, revisionSha256: rev2.revisionSha256 }),
          ],
        }),
      }),
      h.controller.signal,
      null,
      4,
    );

    approvedArtifacts.mockResolvedValueOnce({
      revision: makeRevision("Orders", [
        {
          operationId: opId,
          name: "list",
          label: "List",
          tableId,
          kind: "create",
          access: "owner",
          readOnly: false,
          fieldIds: [fieldId],
        },
      ]),
      schemaSql: "",
      active: true,
    });
    await expect(
      handler(
        { action: "reviewReactivation", workspaceId: "w", publicationId: historyId },
        "caller",
        h.operation,
      ),
    ).rejects.toThrow("Collection rules changed since this version was approved.");

    storedCandidate = {
      ...storedCandidate,
      external: parseAppExternalDeclaration({
        events: {
          method: "GET",
          url: "https://us.posthog.com/api/events/",
          secret: { name: "POSTHOG_KEY", header: "Authorization", prefix: "Bearer " },
        },
      }),
    };
    await expect(
      handler(
        { action: "reviewReactivation", workspaceId: "w", publicationId: historyId },
        localOwnerCliCaller("w"),
        h.operation,
      ),
    ).rejects.toThrow(/outside services with a workspace secret/);
  });

  it("checks collection.yaml sha256 when restoring a document Collection app", async () => {
    const historyId = "e".repeat(64);
    const collection = {
      kind: "collection-create" as const,
      collectionPath: "app/responses",
      schemaSha256: hash,
      allowedFields: ["destination"],
      requiredFields: ["destination"],
      readFields: [],
    };
    let capturedSha = hash;
    let deferredWrites: string[] = [];
    const h = harness();
    const handler = createLocalOwnerAppPublicationHandler({
      datasetForWorkspace: vi.fn(
        async () =>
          ({
            apps: {
              activate: vi.fn(),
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
                    files: [
                      {
                        path: "bundle.js",
                        sha256: hash,
                        byteLength: 1,
                        contentType: "text/javascript; charset=utf-8",
                      },
                    ],
                    capabilities: [collection],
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
      flushCapture: vi.fn(async () => ({ deferredWrites })),
      withAdapter: async (_workspace, work) =>
        work({
          getActiveVersion: async () => null,
          listVersions: async () => [{ id: "main" }],
          captureSourceMetadata: vi.fn(async () => ({
            files: [{ path: "app/responses/collection.yaml", sha256: capturedSha }],
          })),
        } as never),
      compile: vi.fn(),
    });

    expect(
      await handler(
        { action: "reviewReactivation", workspaceId: "w", publicationId: historyId },
        "caller",
        h.operation,
      ),
    ).toMatchObject({ kind: "prepared", local: true, capabilities: [collection] });

    capturedSha = "f".repeat(64);
    await expect(
      handler(
        { action: "reviewReactivation", workspaceId: "w", publicationId: historyId },
        "caller",
        h.operation,
      ),
    ).rejects.toThrow("The Collection schema changed. Prepare the app again.");

    capturedSha = hash;
    deferredWrites = ["app/responses/collection.yaml"];
    await expect(
      handler(
        { action: "reviewReactivation", workspaceId: "w", publicationId: historyId },
        "caller",
        h.operation,
      ),
    ).rejects.toThrow("The Collection schema changed. Prepare the app again.");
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
    ).rejects.toThrow("Switch to Main to restore an earlier app version.");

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
    ).rejects.toThrow("Switch to Main to restore an earlier app version.");
    expect(activate).not.toHaveBeenCalled();
  });
});
