import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  DOCUMENT_SIZES,
  DOCUMENT_SHAPES,
  JOURNAL_CHECKPOINT_ENTRIES,
  documentFixture,
  MiB,
} from "./document-size-fixtures.mjs";
import { compareSummaries } from "./compare-packaged-benchmark.mjs";
import { DocumentValidationPool } from "./document-size-pool.mjs";

const stats = (value, count = 20) => ({ count, p50: value, p95: value, min: value, max: value });
const soak = (mib) => ({
  mib,
  shape: "formatted-retained",
  editsPerMinute: 480,
  memory: [
    { elapsedMs: 600000, kinds: { renderer: { privateBytes: 300000000 } } },
    { elapsedMs: 3600000, kinds: { renderer: { privateBytes: 350000000 } } },
  ],
  compactions: [{ retainedBytes: 100000 }, { retainedBytes: 200000 }],
  compactionTimings: [{ observedUpperBoundMs: 100 }, { observedUpperBoundMs: 100 }],
});
export function passingDocumentSummary() {
  const settings = {
    scenario: "document-size",
    documentMode: "gate",
    documentMiB: [2, 5, 8, 10],
    runCount: 20,
    relaySessions: [1, 2, 4],
    updatesPerSecond: 8,
    churnEdits: 100000,
    soakMinutes: 60,
    keystrokes: 60,
  };
  const result = {
    status: "complete",
    settings,
    diagnostic: false,
    resultSha256: "baseline-receipt",
    freshEditableObservedMs: stats(500),
    restartEditableObservedMs: stats(500),
    documentSize: {
      metricsVersion: 2,
      missingPairs: 0,
      baseline: { resultSha256: "baseline-receipt" },
      controls: { legacyOpenMs: stats(100, 40), linksOpenMs: stats(100, 40) },
      soakAttempts: [10, 8, 5, 2].map(soak),
      cases: {},
    },
  };
  for (const mib of DOCUMENT_SIZES)
    for (const shape of DOCUMENT_SHAPES) {
      const state = mib * MiB + 100000;
      const phase = () => ({
        runs: 40,
        failures: 0,
        firstContentMs: stats(100, 40),
        editReadyMs: stats(200, 40),
        firstKeyMs: stats(16, 40),
        typingMs: stats(16, 40 * 59),
        settleMs: stats(100, 40),
        engineCores: stats(0.25, 40),
        rate: stats(480, 40),
        exportVerified: 3,
        historyVerified: 3,
      });
      const relay = () => ({
        runs: 1,
        failures: 0,
        recoveryVerified: 1,
        longSuffixUpdates: 960,
        maximumSuffixCount: JOURNAL_CHECKPOINT_ENTRIES - 1,
        rate: stats(8, 1),
        fixtureSha256: ["fixture-" + mib + shape],
        socketProbesVerified: 1,
        socketJoinMs: stats(100),
        socketApplyMs: stats(100),
        snapshotBytes: stats(state, 1),
        nativeJoinMs: stats(100),
        nativeSettleMs: stats(100),
        nativeRestartVerified: 1,
        cpuMs: stats(20, 960),
        waitMs: stats(0, 960),
        slotMs: stats(30, 960),
        occupancy: stats(0.4, 1),
        oldGenerationPeakBytes: stats(100 * MiB, 1),
        privatePeakSampledBytes: stats(200 * MiB, 1),
        steadyBytesPerEdit: stats(100, 1),
        stateBytes: stats(state, 960),
        backlogGrowthMs: stats(0, 1),
        initialTransferPerDocumentBytes: stats(state, 1),
        largestStateBytes: state,
        maximumNodes: 60000,
        maximumDepth: 3,
        checkpointCount: 1,
      });
      result.documentSize.cases[mib + "/" + shape] = {
        mib,
        shape,
        pairs: 40,
        repetitions: Array.from({ length: 40 }, (_, i) => i + 1),
        fixtureSha256: ["fixture-" + mib + shape],
        phases: { fresh: phase(), restart: phase() },
        basePhases: { fresh: phase(), restart: phase() },
        peerPhases: Object.fromEntries(
          ["peer", "churn"].map((mode) => [mode, { ...phase(), verified: 40 }]),
        ),
        relay: Object.fromEntries(
          ["separate/1", "separate/2", "separate/4", "shared/4"].map((label) => [label, relay()]),
        ),
        churn: [
          { structural: false, requiredBytes: state, pass: true },
          { structural: true, admission: { status: "refused" } },
        ],
        churnedRelay: [
          ["separate", 1],
          ["separate", 4],
          ["shared", 4],
        ].map(([topology, sessions]) => ({
          topology,
          sessions,
          status: "complete",
          churned: true,
          privatePeakSampledBytes: 200 * MiB,
          largestStateBytes: state,
          updates: Array.from({ length: 240 * sessions }, () => ({
            cpuMs: 20,
            waitMs: 0,
            slotMs: 30,
            oldGenerationBytes: 100 * MiB,
            sampledUsedHeapPeakBytes: 100 * MiB,
          })),
        })),
      };
    }
  return result;
}

test("all fixtures have exact UTF-8 sizes, stable hashes, multilingual text and node headroom", () => {
  for (const mib of DOCUMENT_SIZES)
    for (const shape of DOCUMENT_SHAPES) {
      const value = documentFixture(mib, shape);
      assert.equal(Buffer.byteLength(value.text), mib * MiB);
      assert.equal(value.sha256, documentFixture(mib, shape).sha256);
      assert.match(value.text, /日本語/);
      assert.match(value.text, /مرحبا/);
      assert.ok(value.paragraphBytes >= 700);
      assert.ok(value.paragraphs * 7 < 131072, "Conservative rich-node upper bound");
      assert.equal(value.retained, shape.endsWith("-retained"));
      assert.equal(value.text.includes("# retained source"), value.retained);
    }
  assert.ok(documentFixture(10, "formatted", { structural: true }).paragraphBytes < 150);
});

test("required measurements fail closed; relative gates have spread and frame margins", () => {
  const baseline = passingDocumentSummary();
  const candidate = passingDocumentSummary();
  candidate.freshEditableObservedMs = stats(510);
  candidate.documentSize.cases["10/formatted"].phases.fresh.typingMs = stats(25, 2360);
  const comparison = compareSummaries(baseline, candidate);
  assert.equal(comparison.selectedMiB, 10);
  assert.ok(
    comparison.checks
      .filter((row) => row.marginMs !== undefined)
      .every((row) => row.marginMs >= 17),
  );
  candidate.documentSize.cases["10/formatted"].phases.fresh.typingMs = stats(60, 2360);
  assert.equal(compareSummaries(baseline, candidate).selectedMiB, 8);
  for (const mutate of [
    (v) => {
      delete v.documentSize.cases["2/plain"].phases.restart;
    },
    (v) => {
      delete v.documentSize.cases["2/formatted-retained"].relay["separate/4"].cpuMs;
    },
    (v) => {
      v.documentSize.cases["2/plain"].churn = [];
    },
    (v) => {
      v.documentSize.cases["2/plain"].peerPhases.peer.verified = 0;
    },
    (v) => {
      for (const row of v.documentSize.soakAttempts) row.editsPerMinute = 400;
    },
    (v) => {
      v.documentSize.cases["2/formatted-retained"].relay["separate/4"].maximumSuffixCount = 4080;
    },
  ]) {
    const value = passingDocumentSummary();
    mutate(value);
    assert.equal(compareSummaries(baseline, value).pass, false);
  }
});

// Receipts load after the platform checks, and document-size runs only on Windows.

test("real worker pool preserves capacity, measures the shipping handler and closes all workers", async () => {
  const pool = new DocumentValidationPool(
    fileURLToPath(new URL("../../", import.meta.url)),
    AbortSignal.timeout(60000),
  );
  try {
    const policy = {
      maxStructVisits: 1000,
      maxValueNodeVisits: 1000,
      maxDecodedPayloadByteVisits: 1000,
      maxStructClientGroupVisits: 1000,
      maxDeleteClientGroupVisits: 1000,
      maxDeleteIntervalVisits: 1000,
      maxIndexOperations: 1000,
    };
    const results = await Promise.all(
      Array.from({ length: 4 }, () => pool.submit({ kind: "settlement", policy, input: {} })),
    );
    assert.ok(results.every((row) => row.result.kind === "refused"));
    assert.ok(
      results.every(
        (row) => row.metrics.heapSamples >= 1 && row.metrics.sampledUsedHeapPeakBytes > 0,
      ),
    );
    assert.equal(pool.usage().peakBusy, 2);
  } finally {
    await pool.close();
  }
  await assert.rejects(pool.submit({}), /closed/);
});

test("production checkpoint predicate covers both count and 20 MiB suffix-byte boundaries", async () => {
  const { tsImport } = createRequire(
    join(fileURLToPath(new URL("../../", import.meta.url)), "services/sync-relay/package.json"),
  )("tsx/esm/api");
  const { liveJournalCheckpointDue } = await tsImport(
    "../../services/sync-relay/src/storage/liveJournalCheckpoint.ts",
    import.meta.url,
  );
  assert.equal(liveJournalCheckpointDue(4094, 20 * MiB - 1), false);
  assert.equal(liveJournalCheckpointDue(4095, 10), true);
  assert.equal(liveJournalCheckpointDue(4, 20 * MiB), true);
});
