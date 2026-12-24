import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatasetRevision } from "@dohc/security-contract/dataset";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import type { ClosedAppBuild, ClosedAppBuildRequest } from "./closedAppCompiler";
import { invalidateDatasetAddresses } from "./datasetAddress";
import { captureLiveBuild, type LiveBuildCaptureDeps } from "./liveBuildCapture";
import { prepareLocalAppPublication } from "./ownerAppPublication";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const people: DatasetRevision = {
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
    operations: [
      {
        operationId: id(4),
        name: "list",
        label: "List",
        tableId: id(2),
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [id(3)],
      },
    ],
  },
};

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
  let revision = people;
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
  const state = {
    /** The files other people's applied changes wrote, oldest first. */
    remote: [] as string[],
    synced: false as boolean | null,
    ended: false,
    onScan: () => {},
  };
  const adapter = sourceCaptureAdapter(sources);
  // The engine names the start only while no change since then touched the paths.
  const remoteChanges = vi.spyOn(adapter, "remoteChangesForPaths");
  remoteChanges.mockImplementation(async (since, paths) => {
    const start = since ?? state.remote.length;
    const related = state.remote
      .slice(start)
      .some((file) => paths.some((path) => file === path || file.startsWith(`${path}/`)));
    return { applied: state.remote.length, ...(!related && { unrelatedSince: start }) };
  });
  let running = false;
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
  const soloAllowed = vi.fn(async (_paths: readonly string[]) => true);
  const deps: LiveBuildCaptureDeps = {
    workspaceId: "w",
    workspaceRoot: "/home",
    signal,
    assertCurrent() {
      if (state.ended) throw new Error("The home closed.");
    },
    approvedApp: async () => ({ candidate, history: () => [] }),
    flushCapture: async () => {
      state.onScan();
      return { deferredWrites: [] };
    },
    withAdapter: async (work) => {
      // A run inside a run hangs once a close waits for the outer one.
      if (running) throw new Error("An engine run started inside another.");
      running = true;
      return await work(adapter).finally(() => (running = false));
    },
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
    remoteChanges,
    soloAllowed,
    setCollection: (next: DatasetRevision) => (revision = next),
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
      app.state.synced = true;
      app.state.remote = ["app/main.ts", "shared/theme.ts"];
      // Someone else's change to a file the app doesn't use.
      app.state.onScan = () => app.state.remote.push("notes/today.md");
      expect(await app.open()).toEqual({ kind: "unchanged", remoteChanges: 2 });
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
      const app = await approvedApp({ dataset: true });
      app.state.onScan = () => edit(app.sources);
      expect((await app.open()).kind).not.toBe("unchanged");
      expect(app.compile).toHaveBeenCalledOnce();
      // Whether it may run alone depends on every file the build read, not only the app's folder.
      expect(app.soloAllowed).toHaveBeenCalledWith(
        expect.arrayContaining([
          "app",
          "app/app.publish.json",
          "app/main.ts",
          "shared/theme.ts",
          "private/dataset.json",
        ]),
      );
    }
  });

  it("compiles before it answers when the engine can't say whether someone else changed the app", async () => {
    const app = await approvedApp();
    app.state.onScan = () =>
      app.remoteChanges.mockRejectedValueOnce(new Error("The engine is busy."));
    expect(await app.open()).toEqual({ kind: "unchanged", remoteChanges: 0 });
    expect(app.compile).toHaveBeenCalledOnce();
  });

  it("answers nothing for an unchanged app once its home closes", async () => {
    const app = await approvedApp();
    app.state.onScan = () =>
      app.remoteChanges.mockImplementationOnce(async () => {
        app.state.ended = true;
        return { applied: 0, unrelatedSince: 0 };
      });
    await expect(app.open()).rejects.toThrow("The home closed.");
    expect(app.compile).not.toHaveBeenCalled();
  });

  it("builds the edited source, then reports only that source as unchanged", async () => {
    const app = await approvedApp();
    const approved = new Map(app.sources);
    app.sources.set("app/app.publish.json", '{"version":1,"entryPath":"main.ts"}');
    app.sources.set("app/main.ts", 'document.body.textContent = "edited";');
    const built = await app.open();
    if (built.kind !== "built") throw new Error(`Expected a build, got ${built.kind}.`);
    app.compile.mockClear();
    expect(await app.open(built.sourceRevision, 0)).toMatchObject({ kind: "unchanged" });
    expect(app.compile).not.toHaveBeenCalled();
    // Back at the approved source, the view still runs the edit, so it is not unchanged.
    for (const [path, text] of approved) app.sources.set(path, text);
    expect((await app.open(built.sourceRevision, 0)).kind).not.toBe("unchanged");
  });

  it("asks for review when the same source would reach a Collection's changed actions", async () => {
    const app = await approvedApp({ dataset: true });
    app.setCollection({ ...people, revision: 2, revisionSha256: "b".repeat(64) });
    expect(await app.open()).toEqual({ kind: "needs-review" });
    expect(app.soloAllowed).not.toHaveBeenCalled();
  });

  it("latches review for unchanged source once someone else changed a file it reads, or the home closed", async () => {
    type App = Awaited<ReturnType<typeof approvedApp>>;
    const changes: Array<(app: App) => unknown> = [
      ({ state }) => state.remote.push("app/main.ts"),
      // Files outside the app's folder count too.
      ({ state }) => state.remote.push("shared/theme.ts"),
      ({ state }) => state.remote.push("private/dataset.json"),
      ({ state }) => (state.synced = null),
    ];
    for (const change of changes) {
      const app = await approvedApp({ dataset: true });
      app.state.onScan = () => void change(app);
      expect(await app.open()).toEqual({ kind: "needs-review", latch: true });
    }
  });

  it("latches review when someone else's change arrives while an edited app compiles", async () => {
    const app = await approvedApp();
    app.sources.set("app/main.ts", 'document.body.textContent = "edited";');
    app.compile.mockImplementationOnce((request) => {
      app.state.remote.push("app/main.ts");
      return build(request);
    });
    expect(await app.open()).toEqual({ kind: "needs-review", latch: true });
  });
});
