import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatasetRevision } from "@dohc/security-contract/dataset";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import type { ClosedAppBuild, ClosedAppBuildRequest } from "./closedAppCompiler";
import { invalidateDatasetAddresses } from "./datasetAddress";
import { captureLiveBuild, type LiveBuildCaptureDeps } from "./liveBuildCapture";
import { prepareLocalAppPublication } from "./ownerAppPublication";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const list = (operationIds: string[]) =>
  ({
    datasetId: id(1),
    revision: 1,
    revisionSha256: "a".repeat(64),
    definitionSha256: "a".repeat(64),
    schemaSha256: "a".repeat(64),
    operationsSha256: "a".repeat(64),
    definition: {
      formatVersion: 1,
      datasetId: id(1),
      name: "People",
      schemaPath: "private/schema.sql",
      operationsPath: "private/operations.js",
      tables: [
        {
          tableId: id(2),
          name: "People",
          sqlName: "people",
          primaryKey: "id",
          fields: [
            {
              fieldId: id(3),
              name: "ID",
              sqlColumn: "id",
              type: "text",
              required: true,
              unique: true,
            },
          ],
        },
      ],
      operations: operationIds.map((operationId, index) => ({
        operationId,
        name: index ? "remove" : "list",
        label: index ? "Remove" : "List",
        tableId: id(2),
        kind: index ? "delete" : "read",
        access: "owner",
        readOnly: !index,
        fieldIds: index ? [] : [id(3)],
      })),
    },
  }) as unknown as DatasetRevision;

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
/** One output file that names every input, so each source gets its own build. */
async function build({ inputs }: ClosedAppBuildRequest): Promise<ClosedAppBuild> {
  const lock = inputs.map(({ path, sha256, bytes }) => ({
    path,
    sha256,
    byteLength: bytes.byteLength,
  }));
  const bytes = Buffer.from(JSON.stringify(lock));
  const digest = sha256(bytes);
  return {
    sourceDigest: digest,
    dependencyLock: lock,
    dependencyLockDigest: digest,
    compiler: { recipe: "dohc-closed-app-v6", version: "0.0.0", binarySha256: digest },
    files: [
      {
        path: "bundle.js",
        sha256: digest,
        byteLength: bytes.byteLength,
        contentType: "text/javascript; charset=utf-8",
        bytes,
      },
    ],
    bundleDigest: digest,
    buildDigest: digest,
  };
}

beforeEach(() => invalidateDatasetAddresses({ workspaceId: "w" }));

/** An approved app whose folder this test edits. `onScan` runs as the disk scan does, before the source is read. */
async function approvedApp(options: { dataset?: boolean } = {}) {
  let revision = list([id(4)]);
  const sources = new Map<string, string>([
    [
      "app/app.publish.json",
      JSON.stringify({
        version: 1,
        entryPath: "main.ts",
        packageMap: { theme: "../shared/theme.ts" },
        inputs: ["main.ts", "../shared/theme.ts"],
        ...(options.dataset && {
          dataset: { kind: "dataset", datasetPath: "private/dataset.json", operations: ["list"] },
        }),
      }),
    ],
    ["app/main.ts", 'import { color } from "theme"; document.body.textContent = color;'],
    ["shared/theme.ts", 'export const color = "teal";'],
    ["private/dataset.json", JSON.stringify(revision.definition)],
  ]);
  const adapter = sourceCaptureAdapter(sources);
  const signal = new AbortController().signal;
  const compile = vi.fn(build);
  const datasetRevision = async () => revision;
  const { candidate } = await prepareLocalAppPublication(
    { workspaceId: "w", appRoot: "app", versionId: "main" },
    {
      adapter,
      signal,
      assertCurrent() {},
      deferredWrites: [],
      compile,
      resolveDatasetRevision: datasetRevision,
    },
  );
  compile.mockClear();
  const state = {
    remote: 0,
    // The engine names the start only while no change since then touched the build's files.
    clean: true,
    synced: false as boolean | null,
    onScan: () => {},
  };
  const soloAllowed = vi.fn(async (_paths: readonly string[]) => true);
  const deps: LiveBuildCaptureDeps = {
    workspaceId: "w",
    workspaceRoot: "/home",
    signal,
    assertCurrent() {},
    remoteChanges: async (since) => ({
      applied: state.remote,
      ...(state.clean && { unrelatedSince: since ?? state.remote }),
    }),
    approvedApp: async () => ({ candidate, history: () => [] }),
    flushCapture: async () => {
      state.onScan();
      return { deferredWrites: [] };
    },
    withAdapter: (work) => work(adapter),
    compile,
    datasetRevision,
    syncedOrPaused: () => state.synced,
    soloAllowed,
    onMain: async () => true,
  };
  return {
    sources,
    compile,
    candidate,
    state,
    soloAllowed,
    setList: (next: DatasetRevision) => (revision = next),
    open: (after?: string, baselineRemoteChanges?: number) =>
      captureLiveBuild(
        { appRoot: "app", automatic: true, after, baselineRemoteChanges, onSelected() {} },
        deps,
      ),
  };
}

describe("captureLiveBuild", () => {
  it("reports an unchanged app without compiling it, with or without a Collection", async () => {
    for (const dataset of [false, true]) {
      const app = await approvedApp({ dataset });
      app.state.remote = 3;
      app.state.synced = true;
      expect(await app.open()).toEqual({ kind: "unchanged", remoteChanges: 3 });
      expect(app.compile).not.toHaveBeenCalled();
    }
  });

  it("never reports a changed app as unchanged, even when only the scan on open finds the edit", async () => {
    const edits: Array<(sources: Map<string, string>) => void> = [
      (sources) => sources.set("app/main.ts", 'document.body.textContent = "edited";'),
      // A file the build reads from outside the app's folder.
      (sources) => sources.set("shared/theme.ts", 'export const color = "plum";'),
      (sources) =>
        sources.set(
          "app/app.publish.json",
          sources.get("app/app.publish.json")!.replace('"version":1', '"version":1 '),
        ),
    ];
    for (const edit of edits) {
      const app = await approvedApp();
      app.state.onScan = () => edit(app.sources);
      const opened = await app.open();
      expect(opened.kind).not.toBe("unchanged");
      expect(app.compile).toHaveBeenCalledOnce();
    }
  });

  it("builds the edited source, then reports only that source as unchanged", async () => {
    const app = await approvedApp();
    app.soloAllowed.mockImplementation(async (paths) => paths.includes("app/main.ts"));
    // Inside the app's folder only, so the edit may run without review.
    const approvedManifest = app.sources.get("app/app.publish.json")!;
    const approvedMain = app.sources.get("app/main.ts")!;
    app.sources.set("app/app.publish.json", '{"version":1,"entryPath":"main.ts"}');
    app.sources.set("app/main.ts", 'document.body.textContent = "edited";');
    const built = await app.open();
    if (built.kind !== "built") throw new Error(`Expected a build, got ${built.kind}.`);
    expect(built.sourceRevision).not.toBe(app.candidate.sourceRevision);
    app.compile.mockClear();
    expect(await app.open(built.sourceRevision, 0)).toMatchObject({ kind: "unchanged" });
    expect(app.compile).not.toHaveBeenCalled();
    // Back at the approved source, the view still runs the edit, so it is not unchanged.
    app.sources.set("app/app.publish.json", approvedManifest);
    app.sources.set("app/main.ts", approvedMain);
    expect((await app.open(built.sourceRevision, 0)).kind).not.toBe("unchanged");
  });

  it("asks for review when the same source would reach a Collection's changed actions", async () => {
    const app = await approvedApp({ dataset: true });
    app.setList({ ...list([id(4)]), revision: 2, revisionSha256: "b".repeat(64) });
    expect(await app.open()).toEqual({ kind: "needs-review" });
    expect(app.soloAllowed).not.toHaveBeenCalled();
  });

  it("latches review for unchanged source once someone else's change may be in it, or the home closed", async () => {
    for (const change of [
      (state: { clean: boolean }) => (state.clean = false),
      (state: { remote: number; clean: boolean }) => ((state.remote = 4), (state.clean = false)),
      (state: { synced: boolean | null }) => (state.synced = null),
    ]) {
      const app = await approvedApp();
      app.state.onScan = () => void change(app.state);
      expect(await app.open()).toEqual({ kind: "needs-review", latch: true });
    }
  });
});
