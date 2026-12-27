import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JournalError } from "@dohc/app-backend-runtime/journal";
import { compileClosedApp } from "./closedAppCompiler";
import type { LocalAppExternal } from "./localAppExternal";
import { createLocalDatasetHost, type LocalDatasetHost } from "./localDatasetHost";
import {
  createLocalStagedApps,
  DatasetSchemaChangedError,
  previewStagedApp,
} from "./localStagedApps";
import { createDryRunAppHost } from "./appFrontendVerifier";
import * as atomicFiles from "../atomicReplaceFile";
import { openedLocalState } from "../testing/preparedLocalState";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { unguardedCollections } from "../testing/collectionsHolder";

const EXAMPLE_ROOT = resolve(import.meta.dirname, "../../../../examples/personal-control-tower");
const compileFixture = createDatasetFixtureCompiler();

const roots: string[] = [];
const hosts: LocalDatasetHost[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const host of hosts.splice(0)) await host.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function loadControlTowerFiles(): Promise<Map<string, string>> {
  const relPaths = [
    "app.publish.json",
    "index.tsx",
    "expenses/dataset.json",
    "expenses/schema.sql",
    "expenses/operations.js",
    "workouts/dataset.json",
    "workouts/schema.sql",
    "workouts/operations.js",
  ];
  const entries = await Promise.all(
    relPaths.map(
      async (rel) =>
        [`personal-control-tower/${rel}`, await readFile(join(EXAMPLE_ROOT, rel), "utf8")] as const,
    ),
  );
  return new Map(entries);
}

async function openFixture(overrides?: {
  workspaceRoot?: string;
  onBeforeApproveCreate?: (revisionSha256: string) => void | Promise<void>;
  onBeforePrepareMigration?: (datasetId: string) => void | Promise<void>;
  external?: LocalAppExternal;
}) {
  const workspaceRoot =
    overrides?.workspaceRoot ?? (await mkdtemp(join(tmpdir(), "dohc-staged-apps-")));
  if (!overrides?.workspaceRoot) {
    roots.push(workspaceRoot);
    await openedLocalState({ workspaceId: "w", rootPath: workspaceRoot });
  }
  const host = await createLocalDatasetHost({
    localPersonId: () => "person-local",
    workspaceId: "w",
    workspaceRoot,
    capacityBytes: 4 * 1024 * 1024,
    compile: compileFixture,
    holder: unguardedCollections,
    ...(overrides?.external ? { external: overrides.external } : {}),
  });
  hosts.push(host);
  const staged = createLocalStagedApps({
    workspaceId: "w",
    workspaceRoot,
    assertCurrent() {},
    compile: compileClosedApp,
    preflightCreate: (input) => host.preflightCreate(input),
    tryApprovedArtifacts: async (datasetId) => {
      try {
        return host.approvedArtifacts(datasetId);
      } catch (error) {
        if (
          error instanceof JournalError &&
          error.code === "conflict" &&
          error.message === "This Collection is not set up yet."
        )
          return null;
        throw error;
      }
    },
    prepareCreate: (input) => host.prepare(input),
    discardCreate: (id) => host.discard(id),
    prepareMigrationCandidate: async (input) => {
      await overrides?.onBeforePrepareMigration?.(input.revision.datasetId);
      return host.prepareMigrationCandidate(input);
    },
    approveMigrationCandidate: (input) => host.approveMigrationCandidate(input),
    discardMigrationCandidate: (input) => host.discardMigrationCandidate(input),
    admitApp: async () => ({ window: true }),
    activateApp: (prepared, signal, by) => host.apps.activate(prepared, signal, by),
    withExclusiveDatasets: (datasetIds, signal, work) =>
      host.withExclusiveDatasets(datasetIds, signal, (exclusive) =>
        work({
          approve: async (input) => {
            await overrides?.onBeforeApproveCreate?.(input.revisionSha256);
            return exclusive.approve(input);
          },
          approveMigrationCandidate: (input) => exclusive.approveMigrationCandidate(input),
        }),
      ),
  });
  return { workspaceRoot, host, staged };
}

async function controlTowerReview() {
  const { workspaceRoot, host, staged } = await openFixture();
  const files = await loadControlTowerFiles();
  const controller = new AbortController();
  const stage = () =>
    staged.stage({
      appRoot: "personal-control-tower",
      deferredWrites: [],
      adapter: sourceCaptureAdapter(files),
      signal: controller.signal,
    });
  const approve = ({ stageId, reviewDigest }: Awaited<ReturnType<typeof stage>>) =>
    staged.approve({ stageId, reviewDigest, fromWindow: true, signal: controller.signal });
  const changeRules = (collection: string) => {
    const path = `personal-control-tower/${collection}/operations.js`;
    files.set(path, files.get(path)! + "\n// v2\n");
  };
  return { workspaceRoot, host, controller, stage, approve, changeRules };
}

describe("localStagedApps", () => {
  it("activates an app with no Collections without taking a Collection lock", async () => {
    const { host, staged } = await openFixture();
    const lock = vi.spyOn(host, "withExclusiveDatasets");
    const signal = new AbortController().signal;
    const files = new Map([
      ["app/index.js", 'document.title = "Example";'],
      [
        "app/app.publish.json",
        JSON.stringify({ entryPath: "index.js", inputs: ["index.js"], packageMap: {} }),
      ],
    ]);
    const { stageId, reviewDigest } = await staged.stage({
      appRoot: "app",
      deferredWrites: [],
      adapter: sourceCaptureAdapter(files),
      signal,
    });
    const approved = await staged.approve({ stageId, reviewDigest, fromWindow: true, signal });
    expect(approved.collectionsApplied).toEqual([]);
    expect(host.apps.has(approved.publicationId)).toBe(true);
    expect(lock).not.toHaveBeenCalled();
  });

  it.each(["staging", "approval", "the approval marker write"])(
    "discards a pending migration when cancelled during %s",
    async (phase) => {
      const { host, controller, stage, approve, changeRules } = await controlTowerReview();
      await approve(await stage());
      changeRules("expenses");
      const reviewed = phase === "staging" ? null : await stage();
      const cancel = () => controller.abort(new Error("Cancelled app update"));
      if (phase === "the approval marker write") {
        const replace = atomicFiles.atomicReplaceFile;
        vi.spyOn(atomicFiles, "atomicReplaceFile").mockImplementation(async (...args) => {
          await replace(...args);
          if (args[0].endsWith(join(reviewed!.stageId, "proposal.json"))) cancel();
        });
      } else {
        const prepare = host.prepareMigrationCandidate;
        vi.spyOn(host, "prepareMigrationCandidate").mockImplementationOnce(async (input) => {
          const candidate = await prepare(input);
          cancel();
          return candidate;
        });
      }
      const discard = vi.spyOn(host, "discardMigrationCandidate");
      await expect(reviewed ? approve(reviewed) : stage()).rejects.toThrow("Cancelled app update");
      expect(discard).toHaveBeenCalledTimes(1);
      await expect(discard.mock.results[0]!.value).resolves.toBeUndefined();
    },
  );

  it("stages the two-Collection Personal Control Tower under .dohc/local/, approves in one action, and executes live reads and writes", async () => {
    const { workspaceRoot, host, staged } = await openFixture();
    const files = await loadControlTowerFiles();
    const signal = new AbortController().signal;

    const summary = await staged.stage({
      appRoot: "personal-control-tower",
      deferredWrites: [],
      adapter: sourceCaptureAdapter(files),
      signal,
    });

    expect(await readdir(workspaceRoot)).toEqual([".dohc"]);
    const stageDirs = await readdir(join(workspaceRoot, ".dohc", "local", "staged-apps"));
    expect(stageDirs).toEqual([summary.stageId]);

    expect(summary.appRoot).toBe("personal-control-tower");
    expect(summary.collections).toHaveLength(2);
    expect(summary.collections.map((c) => c.name).sort()).toEqual(["Expenses", "Workouts"]);
    expect(summary.collections.every((c) => c.action === "create" && !c.applied)).toBe(true);
    expect(summary.capabilities).toHaveLength(2);
    expect(host.list().datasets).toHaveLength(0);

    files.set(
      "personal-control-tower/expenses/operations.js",
      "globalThis.operations = { listExpenses() { return ['TAMPERED']; } };",
    );

    await expect(
      staged.approve({
        stageId: summary.stageId,
        reviewDigest: "0".repeat(64),
        fromWindow: true,
        signal,
      }),
    ).rejects.toThrow(/changed or expired/i);
    expect(host.list().datasets).toHaveLength(0);

    const approved = await staged.approve({
      stageId: summary.stageId,
      reviewDigest: summary.reviewDigest,
      fromWindow: true,
      signal,
    });
    expect(approved.collectionsApplied).toHaveLength(2);
    expect(host.list().datasets).toHaveLength(2);
    expect(await staged.list()).toEqual([]);

    await host.apps.request(approved.publicationId, "invoke", {
      authorityRevision: approved.authorityRevision,
      dataset: "expenses",
      operation: "addExpense",
      idempotencyKey: "exp-1",
      input: {
        date: "2026-11-23",
        merchant: "Blue Bottle",
        category: "Food",
        amount: 6.5,
        note: "Cortado",
      },
    });
    await host.apps.request(approved.publicationId, "invoke", {
      authorityRevision: approved.authorityRevision,
      dataset: "workouts",
      operation: "logWorkout",
      idempotencyKey: "wrk-1",
      input: {
        date: "2026-11-23",
        activity: "Morning 5K",
        minutes: 28,
        effort: "Moderate",
        notes: "Tempo run",
      },
    });

    const expList = (await host.apps.request(approved.publicationId, "invoke", {
      authorityRevision: approved.authorityRevision,
      dataset: "expenses",
      operation: "listExpenses",
      idempotencyKey: "exp-list",
      input: {},
    })) as { result: Array<{ merchant: string; amount: number }> };
    const wrkList = (await host.apps.request(approved.publicationId, "invoke", {
      authorityRevision: approved.authorityRevision,
      dataset: "workouts",
      operation: "listWorkouts",
      idempotencyKey: "wrk-list",
      input: {},
    })) as { result: Array<{ activity: string; minutes: number }> };

    expect(expList.result).toEqual([
      expect.objectContaining({ merchant: "Blue Bottle", amount: 6.5 }),
    ]);
    expect(wrkList.result).toEqual([
      expect.objectContaining({ activity: "Morning 5K", minutes: 28 }),
    ]);

    const updatedFiles = await loadControlTowerFiles();
    updatedFiles.set(
      "personal-control-tower/expenses/operations.js",
      updatedFiles
        .get("personal-control-tower/expenses/operations.js")!
        .replace("LIMIT 200", "LIMIT 100"),
    );
    const secondStage = await staged.stage({
      appRoot: "personal-control-tower",
      deferredWrites: [],
      adapter: sourceCaptureAdapter(updatedFiles),
      signal,
    });
    const expStep = secondStage.collections.find((c) => c.alias === "expenses")!;
    const wrkStep = secondStage.collections.find((c) => c.alias === "workouts")!;
    expect(expStep.action).toBe("migrate");
    expect(expStep.migrationPath).toBeNull();
    expect(expStep.changes?.some((c) => c.summary.includes("code"))).toBe(true);
    expect(wrkStep.action).toBe("unchanged");

    const secondApproved = await staged.approve({
      stageId: secondStage.stageId,
      reviewDigest: secondStage.reviewDigest,
      fromWindow: true,
      signal,
    });
    expect(secondApproved.collectionsApplied).toHaveLength(1);
    expect(secondApproved.collectionsApplied[0]).toMatchObject({ action: "migrate", revision: 2 });

    const expAfter = (await host.apps.request(secondApproved.publicationId, "invoke", {
      authorityRevision: secondApproved.authorityRevision,
      dataset: "expenses",
      operation: "listExpenses",
      idempotencyKey: "exp-list-after",
      input: {},
    })) as { result: Array<{ merchant: string }> };
    expect(expAfter.result).toEqual([expect.objectContaining({ merchant: "Blue Bottle" })]);

    const schemaChangedFiles = new Map(updatedFiles);
    schemaChangedFiles.set(
      "personal-control-tower/expenses/schema.sql",
      `${updatedFiles.get("personal-control-tower/expenses/schema.sql")!}\n-- altered\n`,
    );
    await expect(
      staged.stage({
        appRoot: "personal-control-tower",
        deferredWrites: [],
        adapter: sourceCaptureAdapter(schemaChangedFiles),
        signal,
      }),
    ).rejects.toThrow(DatasetSchemaChangedError);
  }, 60_000);

  it.each(["preflight", "apply"])(
    "stops before the first change when a cursor differs during %s",
    async (phase) => {
      const { host, stage, approve, changeRules } = await controlTowerReview();
      await approve(await stage());
      changeRules("expenses");
      changeRules("workouts");
      const review = await stage();
      // A stale second Collection must stop the first in preflight. A first Collection
      // that changed after preflight must still be caught before its migration.
      const target = review.collections[phase === "preflight" ? 1 : 0]!;
      const read = host.approvedArtifacts;
      let reads = 0;
      vi.spyOn(host, "approvedArtifacts").mockImplementation((id) => {
        const current = read(id);
        if (id !== target.datasetId || ++reads !== (phase === "preflight" ? 1 : 2)) return current;
        return { ...current, cursor: { ...current.cursor, revision: current.cursor.revision + 1 } };
      });
      const prepare = vi.spyOn(host, "prepareMigrationCandidate");
      await expect(approve(review)).rejects.toThrow(/changed after staging/);
      expect(prepare).not.toHaveBeenCalled();
    },
    60_000,
  );

  it.each(["create", "migrate"])(
    "resumes a committed %s only with its matching recovery marker",
    async (action) => {
      const { workspaceRoot, host, stage, approve, changeRules } = await controlTowerReview();
      if (action === "migrate") {
        await approve(await stage());
        changeRules("expenses");
      }
      const review = await stage();
      const path = join(
        workspaceRoot,
        ".dohc",
        "local",
        "staged-apps",
        review.stageId,
        "proposal.json",
      );
      const replace = atomicFiles.atomicReplaceFile;
      let writes = 0;
      const save = vi
        .spyOn(atomicFiles, "atomicReplaceFile")
        .mockImplementation(async (...args) => {
          if (args[0] === path && ++writes === 2) throw new Error("Interrupted receipt write");
          await replace(...args);
        });
      await expect(approve(review)).rejects.toThrow("Interrupted receipt write");
      save.mockRestore();
      const saved = await readFile(path, "utf8");
      const proposal = JSON.parse(saved);
      expect(proposal.inProgress.action).toBe(action);
      const applied = review.collections.find((step) => step.action === action)!;
      expect(host.approvedArtifacts(applied.datasetId).revision.revisionSha256).toBe(
        applied.targetRevisionSha256,
      );
      delete proposal.inProgress;
      await writeFile(path, JSON.stringify(proposal));
      await expect(approve(review)).rejects.toThrow(
        action === "create" ? /already exists/ : /changed after staging/,
      );
      await writeFile(path, saved);
      expect((await approve(review)).collectionsApplied).toEqual(
        review.collections
          .filter((step) => step.action !== "unchanged")
          .map((step) => ({
            datasetId: step.datasetId,
            action: step.action,
            revision: step.targetRevision,
            revisionSha256: step.targetRevisionSha256,
          })),
      );
    },
    60_000,
  );

  it("records durable per-step receipts for crash-safe idempotent resume and supports discard", async () => {
    let calls = 0;
    const { workspaceRoot, staged, host } = await openFixture({
      onBeforeApproveCreate: () => {
        calls += 1;
        if (calls === 2) throw new Error("Simulated crash before second Collection.");
      },
    });
    const files = await loadControlTowerFiles();
    const signal = new AbortController().signal;

    const summary = await staged.stage({
      appRoot: "personal-control-tower",
      deferredWrites: [],
      adapter: sourceCaptureAdapter(files),
      signal,
    });

    await expect(
      staged.approve({
        stageId: summary.stageId,
        reviewDigest: summary.reviewDigest,
        fromWindow: true,
        signal,
      }),
    ).rejects.toThrow(/Simulated crash/);

    const [pending] = await staged.list("personal-control-tower");
    expect(pending).toBeDefined();
    expect(pending!.collections.filter((c) => c.applied)).toHaveLength(1);
    expect(pending!.collections.filter((c) => !c.applied)).toHaveLength(1);
    expect(host.list().datasets).toHaveLength(1);

    await host.close();
    const reopened = await openFixture({ workspaceRoot });
    const [reopenedPending] = await reopened.staged.list("personal-control-tower");
    expect(reopenedPending?.collections.filter((c) => c.applied)).toHaveLength(1);

    const resumed = await reopened.staged.approve({
      stageId: summary.stageId,
      reviewDigest: summary.reviewDigest,
      fromWindow: true,
      signal,
    });
    expect(resumed.collectionsApplied).toHaveLength(2);
    expect(reopened.host.list().datasets).toHaveLength(2);
    expect(await reopened.staged.list()).toEqual([]);

    const third = await reopened.staged.stage({
      appRoot: "personal-control-tower",
      deferredWrites: [],
      adapter: sourceCaptureAdapter(files),
      signal,
    });
    expect(await reopened.staged.list()).toHaveLength(1);
    await reopened.staged.discard(third.stageId);
    expect(await reopened.staged.list()).toEqual([]);
  }, 60_000);

  it("blocks concurrent live writes during staged migration approval so active apps stay consistent", async () => {
    let concurrentWriteError: unknown = null;
    let initialPublicationId = "";
    let initialAuthorityRevision = 0;
    let duringApprove = false;
    let injected = false;
    let hostRef!: LocalDatasetHost;
    const { host, staged } = await openFixture({
      onBeforePrepareMigration: async () => {
        if (!duringApprove || injected) return;
        injected = true;
        try {
          await hostRef.apps.request(initialPublicationId, "invoke", {
            authorityRevision: initialAuthorityRevision,
            dataset: "workouts",
            operation: "logWorkout",
            idempotencyKey: "wrk-during-approval",
            input: {
              date: "2026-11-23",
              activity: "Sprint",
              minutes: 15,
              effort: "Hard",
              notes: "",
            },
          });
        } catch (error) {
          concurrentWriteError = error;
        }
      },
    });
    hostRef = host;
    const files = await loadControlTowerFiles();
    const signal = new AbortController().signal;

    const initialStage = await staged.stage({
      appRoot: "personal-control-tower",
      deferredWrites: [],
      adapter: sourceCaptureAdapter(files),
      signal,
    });
    const initialApproved = await staged.approve({
      stageId: initialStage.stageId,
      reviewDigest: initialStage.reviewDigest,
      fromWindow: true,
      signal,
    });
    initialPublicationId = initialApproved.publicationId;
    initialAuthorityRevision = initialApproved.authorityRevision;
    const expensesCol = initialStage.collections.find((c) => c.alias === "expenses")!;
    const workoutsCol = initialStage.collections.find((c) => c.alias === "workouts")!;

    const updatedFiles = new Map(files);
    updatedFiles.set(
      "personal-control-tower/expenses/operations.js",
      `${files.get("personal-control-tower/expenses/operations.js")!}\n// expense v2\n`,
    );
    updatedFiles.set(
      "personal-control-tower/workouts/operations.js",
      `${files.get("personal-control-tower/workouts/operations.js")!}\n// workout v2\n`,
    );
    const updateStage = await staged.stage({
      appRoot: "personal-control-tower",
      deferredWrites: [],
      adapter: sourceCaptureAdapter(updatedFiles),
      signal,
    });

    duringApprove = true;
    const migrated = await staged.approve({
      stageId: updateStage.stageId,
      reviewDigest: updateStage.reviewDigest,
      fromWindow: true,
      signal,
    });
    expect(injected).toBe(true);
    expect(concurrentWriteError).toBeInstanceOf(JournalError);
    expect((concurrentWriteError as Error).message).toMatch(/being updated/i);
    expect(migrated.collectionsApplied).toHaveLength(2);
    expect(host.approvedArtifacts(expensesCol.datasetId).revision.revision).toBe(2);
    expect(host.approvedArtifacts(workoutsCol.datasetId).revision.revision).toBe(2);
    expect(host.apps.list("personal-control-tower", "main").some((p) => p.active)).toBe(true);
  }, 60_000);

  it("refuses approval when staged revision.json fields are modified", async () => {
    const { workspaceRoot, host, staged } = await openFixture();
    const files = await loadControlTowerFiles();
    const signal = new AbortController().signal;

    const summary = await staged.stage({
      appRoot: "personal-control-tower",
      deferredWrites: [],
      adapter: sourceCaptureAdapter(files),
      signal,
    });

    const expensesCol = summary.collections.find((c) => c.alias === "expenses")!;
    const revisionPath = join(
      workspaceRoot,
      ".dohc",
      "local",
      "staged-apps",
      summary.stageId,
      "collections",
      expensesCol.datasetId,
      "revision.json",
    );
    const parsed = JSON.parse(await readFile(revisionPath, "utf8")) as {
      schemaSha256: string;
    };
    parsed.schemaSha256 = parsed.schemaSha256.startsWith("0")
      ? `1${parsed.schemaSha256.slice(1)}`
      : `0${parsed.schemaSha256.slice(1)}`;
    await writeFile(revisionPath, JSON.stringify(parsed));

    await expect(
      staged.approve({
        stageId: summary.stageId,
        reviewDigest: summary.reviewDigest,
        fromWindow: true,
        signal,
      }),
    ).rejects.toThrow(/failed integrity check/i);
    expect(host.list().datasets).toHaveLength(0);
  }, 60_000);

  it("keeps the likely secret scan in the staged review", async () => {
    const { staged } = await openFixture();
    const files = await loadControlTowerFiles();
    const token = `ghp_${"a".repeat(36)}`;
    files.set(
      "personal-control-tower/index.tsx",
      `${files.get("personal-control-tower/index.tsx")}
const key = "${token}";
`,
    );
    const signal = new AbortController().signal;

    const summary = await staged.stage({
      appRoot: "personal-control-tower",
      deferredWrites: [],
      adapter: sourceCaptureAdapter(files),
      signal,
    });

    const expected = [{ path: "personal-control-tower/index.tsx", prefix: "ghp_" }];
    expect(summary.likelySecrets).toEqual(expected);
    expect((await staged.list("personal-control-tower"))[0]?.likelySecrets).toEqual(expected);
    expect(JSON.stringify(summary)).not.toContain(token);
  }, 60_000);

  it("asks for a Collection's dataset.json path when an app names it by id", async () => {
    const { staged } = await openFixture();
    const files = await loadControlTowerFiles();
    const manifest = JSON.parse(files.get("personal-control-tower/app.publish.json")!) as {
      datasets: Record<string, Record<string, unknown>>;
    };
    const { datasetPath: _path, ...expenses } = manifest.datasets.expenses!;
    manifest.datasets.expenses = { ...expenses, datasetId: "00000000-0000-4000-8000-000000000001" };
    files.set("personal-control-tower/app.publish.json", JSON.stringify(manifest));
    await expect(
      staged.stage({
        appRoot: "personal-control-tower",
        deferredWrites: [],
        adapter: sourceCaptureAdapter(files),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(
      "personal-control-tower/app.publish.json names a Collection by datasetId. Name it by its dataset.json path.",
    );
  });

  it("stages an external app for window-only approval and previews it without external access", async () => {
    const externalCall = vi.fn(async () => ({ status: 200, data: { rate: 1 } }));
    const { workspaceRoot, host, staged } = await openFixture({
      external: { unavailable: () => null, call: externalCall },
    });
    const files = await loadControlTowerFiles();
    const manifest = JSON.parse(files.get("personal-control-tower/app.publish.json")!) as Record<
      string,
      unknown
    >;
    manifest.external = {
      fetchRate: {
        method: "GET",
        url: "https://api.example.com/v1/rates",
        secret: { name: "FX_API_KEY", header: "Authorization", prefix: "Bearer " },
      },
    };
    files.set("personal-control-tower/app.publish.json", JSON.stringify(manifest, null, 2));
    const signal = new AbortController().signal;

    const summary = await staged.stage({
      appRoot: "personal-control-tower",
      deferredWrites: [],
      adapter: sourceCaptureAdapter(files),
      signal,
    });
    expect(summary.external).toEqual([
      expect.objectContaining({
        name: "fetchRate",
        method: "GET",
        host: "api.example.com",
      }),
    ]);

    // CLI/MCP cannot approve an external staged app; only the desktop window can.
    await expect(
      staged.approve({
        stageId: summary.stageId,
        reviewDigest: summary.reviewDigest,
        fromWindow: false,
        signal,
      }),
    ).rejects.toThrow(/Approve it in the dohc window/i);
    expect(host.list().datasets).toHaveLength(0);

    // Staged preview runs on a dry-run host that exposes no external executor or workspace secrets.
    const preview = await previewStagedApp({
      workspaceId: "w",
      workspaceRoot,
      stageId: summary.stageId,
      reviewDigest: summary.reviewDigest,
      approvedArtifacts: async (datasetId) => host.approvedArtifacts(datasetId),
      withAdapter: async (work) => work(sourceCaptureAdapter(files)),
      assertCurrent() {},
      signal,
    });
    expect(preview.candidate.external).toHaveLength(1);
    const dryRun = await createDryRunAppHost({
      candidate: preview.candidate,
      files: preview.files,
      resolvedDatasets: preview.resolvedDatasets,
      collectionSchemaText: preview.collectionSchemaText,
      datasetRuntime: {},
      compileDataset: compileFixture,
      assertCurrent() {},
      signal,
    });
    try {
      const url = await dryRun.host.launch(dryRun.publicationId, signal);
      const parsed = new URL(url);
      const sessionRes = await fetch(`${parsed.origin}/session`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: parsed.origin },
        body: JSON.stringify({ handoff: parsed.hash.slice(1) }),
      });
      expect(sessionRes.status).toBe(200);
      const { proof } = (await sessionRes.json()) as { proof: string };
      const extRes = await fetch(`${parsed.origin}/backend`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: parsed.origin,
          "x-dohc-app-proof": proof,
        },
        body: JSON.stringify({ id: "ext-1", op: "backend.external", operation: "fetchRate" }),
      });
      expect(extRes.status).toBeGreaterThanOrEqual(400);
      expect(externalCall).not.toHaveBeenCalled();
    } finally {
      await dryRun.close();
    }

    // Window approval succeeds, activating the Collections and the external app.
    const approved = await staged.approve({
      stageId: summary.stageId,
      reviewDigest: summary.reviewDigest,
      fromWindow: true,
      signal,
    });
    expect(approved.publicationId).toMatch(/^[a-f0-9]{64}$/);
    expect(await staged.list("personal-control-tower")).toEqual([]);
    const active = host.apps.list("personal-control-tower", "main").find((row) => row.active);
    expect(active?.external).toHaveLength(1);
  }, 60_000);
});
