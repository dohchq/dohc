import { DaemonRefusalError } from "@dohc/workspace-engine-client";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { parseAutomationsFile } from "@dohc/workspace-contracts/automations";
import { createAutomationFormulaEvaluator } from "./automationEvaluatorHost";
import { AutomationStoreNotOpenedError, createAutomationRunStore } from "./automationRunStore";
import {
  CollectionAutomations,
  type CollectionAutomationEngine,
  type CollectionAutomationsOptions,
} from "./collectionAutomations";
import { definitionHash } from "./automationPlan";
import { SHARED_BUTTON_DENIED } from "./buttonPresser";
import type { RelayButtonAuthority } from "@dohc/workspace-contracts/relay";
import { createTestScratch, testStoreFolder } from "./testScratch";

function emptyExecutor(
  store: CollectionAutomationsOptions["store"],
  overrides: Partial<CollectionAutomationsOptions> = {},
) {
  const engine = {
    listCollections: async () => ({ collections: [] }),
    releaseAutomationGroups: async () => ({
      watchedGeneration: 0,
      handover: { floorMs: 0, automations: [] },
    }),
    claimNextAutomation: async () => null,
    listAutomationClaims: async () => ({ claims: [], next: null }),
    listAutomationFailures: async () => ({ failures: [] }),
    pruneAutomationHistory: async () => ({ pruned: 0, more: false }),
  } as unknown as CollectionAutomationEngine;
  const roster = { kind: "owner" as const, ownerUserId: "owner", grants: [] };
  const evaluator = createAutomationFormulaEvaluator();
  const executor = new CollectionAutomations({
    withEngine: async (work) => work(engine),
    withRecordWrites: async () => {
      throw Error("Unexpected record write");
    },
    withUndoWrites: async () => {
      throw Error("Unexpected Undo");
    },
    readText: async () => null,
    writeText: async () => ({ status: "conflict" }),
    pathExists: async () => false,
    roster: async () => roster,
    cachedRoster: async () => roster,
    evaluator: evaluator.forWorkspace("workspace"),
    store,
    personName: (userId) => userId,
    withDatasetHost: async () => null,
    groupHost: async () => null,
    groupRelayRecord: async () => ({ generation: 0, handover: null }),
    reachRelayRecord: async () => ({ generation: 0, reach: null, everShared: false }),
    groupMessagesSkipped: async () => undefined,
    requestHost: async () => undefined,
    readMessageBody: async () => "",
    chat: {
      hasMessage: async () => false,
      directory: async () => null,
      write: async () => {
        throw Error("Unexpected chat");
      },
    },
    postNotice: async () => undefined,
    mayRetryPress: async () => false,
    onPressSettled: () => undefined,
    onPressWaiting: () => undefined,
    onRunsChanged: () => undefined,
    reportFailure: async () => undefined,
    withdrawFailure: async () => undefined,
    onSwitchedOff: () => undefined,
    onHoldsChanged: () => undefined,
    onAutomationsChanged: () => undefined,
    onError: vi.fn(),
    ...overrides,
  });
  return { executor, evaluator, engine };
}

it("retries a busy reconcile during background open without rejecting or reporting a failure", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const store = createAutomationRunStore(
    testStoreFolder(await createTestScratch("dohc-open-busy-")),
  );
  const errors = vi.fn((_where: string, error: unknown) => {
    throw error;
  });
  const reconciled = Promise.withResolvers<void>();
  const { executor, evaluator, engine } = emptyExecutor(store, {
    onError: errors,
    onAutomationsChanged: () => reconciled.resolve(),
  });
  const busy = new DaemonRefusalError(
    { code: "OVERLOADED", message: "engine-store-busy", retry: "afterBackoff" },
    undefined,
  );
  const release = vi.spyOn(engine, "releaseAutomationGroups").mockRejectedValueOnce(busy);
  const opened = Promise.withResolvers<void>();
  // The relay starts open in the background and forwards rejections to its error reporter.
  void executor.open().then(
    () => opened.resolve(),
    (error: unknown) => {
      opened.resolve();
      throw error;
    },
  );
  try {
    await opened.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(errors).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(release).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await reconciled.promise;
    await executor.idle();
    expect(release).toHaveBeenCalledTimes(2);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    await executor.dispose();
    await evaluator.close();
    vi.useRealTimers();
  }
});

it("keeps every definition held while the engine has no version to list", async () => {
  const store = createAutomationRunStore(
    testStoreFolder(await createTestScratch("dohc-no-version-yet-")),
  );
  await store.saveReachVerdicts({
    verdicts: [],
    hostRecord: 0,
    unproven: [],
    unprovenAll: true,
    unprovenFolders: [],
    unprovenPaths: [],
    pending: null,
    taken: null,
  });
  const { executor, evaluator, engine } = emptyExecutor(store);
  const versions: Array<{ id: string }> = [];
  Object.assign(engine, {
    listVersions: async () => versions,
    listTextFileMetadata: async () => [],
  });
  const heldAfterPull = async () => {
    executor.relayAnswered();
    // Queued behind the listing the pull asks for.
    await executor.resyncFileObservation();
    return (await store.readReachVerdicts()).unprovenAll;
  };
  try {
    await executor.open();
    expect(await heldAfterPull()).toBe(true);
    versions.push({ id: "main" });
    expect(await heldAfterPull()).toBe(false);
  } finally {
    await executor.dispose();
    await evaluator.close();
  }
});

it("opens once the workspace opens, after an open that came first could not read the run store", async () => {
  const store = createAutomationRunStore(
    testStoreFolder(await createTestScratch("dohc-open-before-workspace-")),
  );
  const changed = vi.fn();
  const { executor, evaluator } = emptyExecutor(store, { onAutomationsChanged: changed });
  vi.spyOn(store, "readReachVerdicts").mockRejectedValueOnce(
    new AutomationStoreNotOpenedError("The workspace has not finished opening."),
  );
  try {
    void executor.open();
    await executor.workspaceOpened();
    expect(changed).toHaveBeenCalledTimes(1);
  } finally {
    await executor.dispose();
    await evaluator.close();
  }
});

it("says a new workspace's files are still being read, then opens once they are", async () => {
  const store = createAutomationRunStore(
    testStoreFolder(await createTestScratch("dohc-open-while-reading-")),
  );
  const { executor, evaluator } = emptyExecutor(store);
  const updating = new DaemonRefusalError(
    {
      code: "OVERLOADED",
      message: "Workspace is still updating. Try again.",
      retry: "afterBackoff",
    },
    undefined,
  );
  vi.spyOn(store, "readReachVerdicts").mockRejectedValueOnce(updating);
  try {
    const opening = executor.open();
    await expect(executor.automationsIn("Tasks")).rejects.toBe(updating);
    await opening;
    await expect(executor.automationsIn("Tasks")).rejects.toBe(updating);
    await executor.workspaceOpened();
    expect(await executor.automationsIn("Tasks")).toMatchObject({ status: "missing" });
  } finally {
    await executor.dispose();
    await evaluator.close();
  }
});

it("stays closed when the workspace closes while automations are still being read", async () => {
  const store = createAutomationRunStore(
    testStoreFolder(await createTestScratch("dohc-close-while-reading-")),
  );
  const changed = vi.fn();
  const { executor, evaluator } = emptyExecutor(store, { onAutomationsChanged: changed });
  const read = store.readReachVerdicts.bind(store);
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(store, "readReachVerdicts").mockImplementationOnce(async () => {
    reading.resolve();
    await release.promise;
    return read();
  });
  try {
    const opening = executor.workspaceOpened();
    await reading.promise;
    await executor.close();
    release.resolve();
    await opening;
    expect(executor.schedules()).toBeNull();
    expect(changed).not.toHaveBeenCalled();
    await executor.open();
    expect(executor.schedules()).toEqual([]);
  } finally {
    release.resolve();
    await executor.dispose();
    await evaluator.close();
  }
});

it("stays closed when the workspace closes between an open that failed and its retry", async () => {
  const store = createAutomationRunStore(
    testStoreFolder(await createTestScratch("dohc-close-before-retry-")),
  );
  const { executor, evaluator } = emptyExecutor(store);
  vi.spyOn(store, "readReachVerdicts").mockRejectedValueOnce(
    new AutomationStoreNotOpenedError("The workspace has not finished opening."),
  );
  try {
    const closing = executor.open().then(() => executor.close());
    await Promise.all([closing, executor.workspaceOpened()]);
    expect(executor.schedules()).toBeNull();
  } finally {
    await executor.dispose();
    await evaluator.close();
  }
});

it("keeps private reach reasons out of a recipient's direct press and retry", async () => {
  const store = createAutomationRunStore(
    testStoreFolder(await createTestScratch("dohc-button-privacy-")),
  );
  const errors = vi.fn();
  const evaluator = createAutomationFormulaEvaluator();
  const texts = new Map([
    ["Tasks/collection.yaml", "fields: {Status: {type: text}, Press: {type: button}}"],
    ["Budget/collection.yaml", "fields: {Status: {type: text}, Press: {type: button}}"],
    [
      "Tasks/automations.yaml",
      "version: 1\nautomations:\n  - id: spend\n    name: Spend\n    when: {button: Press}\n    do: [{add-record: {Status: Paid}, collection: Budget}]\n",
    ],
  ]);
  expect(parseAutomationsFile(texts.get("Tasks/automations.yaml")!)).toMatchObject({
    status: "read",
    entries: [{ status: "valid" }],
  });
  const roster = {
    kind: "owner" as const,
    ownerUserId: "owner",
    grants: [
      {
        grantId: "editor",
        recipientUserId: "editor",
        recipientEmail: null,
        files: { paths: ["Tasks"], versionId: null, access: "edit" as const },
        chat: null,
      },
    ],
  };
  const engine = {
    listCollections: async () => ({
      collections: ["Tasks", "Budget"].map((path) => ({
        path,
        objectId: path,
        status: "valid",
        reasons: [],
      })),
    }),
    subscribeAutomation: async () => undefined,
    releaseAutomationGroups: async () => ({
      watchedGeneration: 0,
      handover: { floorMs: 0, automations: [] },
    }),
    claimNextAutomation: async () => null,
    listAutomationClaims: async () => ({ claims: [], next: null }),
    listAutomationFailures: async () => ({ failures: [] }),
    pruneAutomationHistory: async () => ({ pruned: 0, more: false }),
  } as unknown as CollectionAutomationEngine;
  const executor = new CollectionAutomations({
    withEngine: async (work) => work(engine),
    withRecordWrites: async () => {
      throw Error("Unexpected record write");
    },
    withUndoWrites: async () => {
      throw Error("Unexpected Undo");
    },
    readText: async (path) =>
      texts.has(path)
        ? {
            text: texts.get(path)!,
            truncated: false,
            contentHash: createHash("sha256").update(texts.get(path)!).digest("hex"),
          }
        : null,
    writeText: async () => ({ status: "conflict" }),
    pathExists: async (path) => texts.has(path),
    roster: async () => roster,
    cachedRoster: async () => roster,
    evaluator: evaluator.forWorkspace("workspace"),
    store,
    personName: (userId) => userId,
    withDatasetHost: async () => null,
    groupHost: async () => null,
    groupRelayRecord: async () => ({ generation: 0, handover: null }),
    reachRelayRecord: async () => ({ generation: 0, reach: null, everShared: false }),
    groupMessagesSkipped: async () => undefined,
    requestHost: async () => undefined,
    readMessageBody: async () => "",
    chat: {
      hasMessage: async () => false,
      directory: async () => null,
      write: async () => {
        throw Error("Unexpected chat");
      },
    },
    postNotice: async () => undefined,
    mayRetryPress: async () => true,
    onPressSettled: () => undefined,
    onPressWaiting: () => undefined,
    onRunsChanged: () => undefined,
    reportFailure: async () => undefined,
    withdrawFailure: async () => undefined,
    onSwitchedOff: () => undefined,
    onHoldsChanged: () => undefined,
    onAutomationsChanged: () => undefined,
    onError: errors,
  });
  try {
    await executor.open();
    const automationId = (await executor.automationIdAt("Tasks", "spend"))!;
    const parsed = parseAutomationsFile(texts.get("Tasks/automations.yaml")!);
    if (parsed.status !== "read" || parsed.entries[0]?.status !== "valid")
      throw Error("Invalid test automation");
    const authority: RelayButtonAuthority = {
      workspaceId: "workspace",
      userId: "editor",
      grantId: "editor",
      grantGeneration: 1,
      hostGeneration: 1,
      automationId,
      collectionPath: "Tasks",
      definitionHash: definitionHash(parsed.entries[0].automation),
      recordId: "record",
      confirmed: [],
      principals: [],
    };
    const seams = executor as unknown as {
      runnableButtonState(): Promise<{ kind: "disabled"; reason: string; denialCause: string }>;
      pressAuthority(): Promise<RelayButtonAuthority>;
      findClaim(): Promise<{ neverStarted: boolean; pressedBy: string; hostPressId: string }>;
    };
    vi.spyOn(seams, "pressAuthority").mockResolvedValue(authority);
    vi.spyOn(seams, "runnableButtonState").mockResolvedValue({
      kind: "disabled",
      reason: "Private Budget is restricted for Ana",
      denialCause: "reach-restricted",
    });
    vi.spyOn(seams, "findClaim").mockResolvedValue({
      neverStarted: false,
      pressedBy: "editor",
      hostPressId: "press",
    });
    await expect(
      executor.pressRelayed(
        {
          automationId,
          collectionPath: "Tasks",
          definitionHash: authority.definitionHash,
          pressId: "press",
          recordId: "record",
          pressedBy: "editor",
          confirmed: [],
        },
        () => undefined,
      ),
    ).rejects.toThrow(SHARED_BUTTON_DENIED);
    expect(await executor.retry({ automationId, claimId: "claim", startOver: false })).toEqual({
      status: "refused",
      reason: SHARED_BUTTON_DENIED,
    });
    expect(
      errors.mock.calls.some(([, error]) =>
        String(error).includes("Private Budget is restricted for Ana"),
      ),
    ).toBe(true);
    // Inspection was ready, then cached sharing changed before press checked again.
    vi.mocked(seams.runnableButtonState).mockResolvedValueOnce({
      kind: "ready",
      automationId,
    } as unknown as Awaited<ReturnType<typeof seams.runnableButtonState>>);
    const pressEngine = engine as unknown as { getAutomationClaim: () => Promise<{ claim: null }> };
    pressEngine.getAutomationClaim = async () => ({ claim: null });
    await expect(
      executor.pressRelayed(
        {
          automationId,
          collectionPath: "Tasks",
          definitionHash: authority.definitionHash,
          pressId: "race",
          recordId: "record",
          pressedBy: "editor",
          confirmed: [],
        },
        () => undefined,
      ),
    ).rejects.toThrow(SHARED_BUTTON_DENIED);
  } finally {
    await executor.dispose();
    await evaluator.close();
  }
});

it("checks a share against the roster listed for it, and says when that is unknown", async () => {
  const store = createAutomationRunStore(
    testStoreFolder(await createTestScratch("dohc-share-impact-")),
  );
  const text =
    "version: 1\nautomations:\n  - id: tell\n    name: Tell\n    when: record-added\n    do:\n      - http: https://hooks.example.com/new\n";
  const listed = { kind: "owner" as const, ownerUserId: "owner", grants: [] };
  const approved = new Set<string>();
  const { executor, evaluator, engine } = emptyExecutor(store, {
    readText: async (path) =>
      path === "Tasks/automations.yaml" ? { text, truncated: false, contentHash: "hash" } : null,
    pathExists: async () => true,
    roster: async () => listed,
    cachedRoster: async () => listed,
    httpApprovals: {
      read: async () => ({ approved, secrets: [] }),
      approve: async ({ approvalDigest }) => void approved.add(approvalDigest),
    },
    onError: (_where, error) => {
      throw error;
    },
  });
  Object.assign(engine, {
    listCollections: async () => ({
      collections: [{ path: "Tasks", objectId: "Tasks", status: "valid", reasons: [] }],
    }),
    subscribeAutomation: async () => {},
  });
  try {
    await executor.open();
    // The owner allows the new webhook step, so it can run now.
    await vi.waitFor(() => expect(executor.holds()).toHaveLength(1));
    const [hold] = executor.holds();
    expect(await executor.confirmReach(hold!)).toBe("confirmed");
    const share = {
      paths: ["Tasks"],
      versionId: null,
      access: "edit" as const,
      recipientEmail: "ana@dohc.test",
    };
    expect(await executor.shareImpact(share, listed)).toMatchObject([
      { automationName: "Tell", collectionPath: "Tasks" },
    ]);
    // The listing made for the share wins over the stored one: there ana
    // already edits Tasks, so this share stops nothing more.
    const anaEdits = {
      ...listed,
      grants: [
        {
          grantId: "g-ana",
          recipientUserId: "ana",
          recipientEmail: "ana@dohc.test",
          files: { paths: ["Tasks"], versionId: null, access: "edit" as const },
          chat: null,
        },
      ],
    };
    expect(await executor.shareImpact(share, anaEdits)).toEqual([]);
    // A sync overlapped the listing, so who can edit is unknown.
    expect(
      await executor.shareImpact(share, {
        kind: "unknown",
        problem: { kind: "unchecked", next: "Sync again." },
      }),
    ).toBe("unknown");
  } finally {
    await executor.dispose();
    await evaluator.close();
  }
});
