import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { compileClosedApp } from "../workspaces/closedAppCompiler";
import { createLocalDatasetHost, type LocalDatasetHost } from "../workspaces/localDatasetHost";
import { createLocalStagedApps } from "../workspaces/localStagedApps";
import { readLocalStateFrom } from "../workspaces/workspaceLocalState";
import { unguardedCollections } from "./collectionsHolder";
import { createDatasetFixtureCompiler } from "./datasetFixtureCompiler";
import { openedLocalState } from "./preparedLocalState";

const compile = createDatasetFixtureCompiler();

export async function openStagedExample(options: {
  name: string;
  personId: string;
  capacityBytes: number;
  lookupApproved: boolean;
}) {
  const workspaceRoot = await mkdtemp(join(tmpdir(), `dohc-${options.name}-`));
  let opened: LocalDatasetHost | undefined;
  onTestFinished(async () => {
    readLocalStateFrom(null);
    const failures: unknown[] = [];
    try {
      await opened?.close();
    } catch (error) {
      failures.push(error);
    }
    try {
      await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 25 });
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) throw failures[0];
  });
  await openedLocalState({ workspaceId: "w", rootPath: workspaceRoot });
  const host = await createLocalDatasetHost({
    localPersonId: () => options.personId,
    workspaceId: "w",
    workspaceRoot,
    capacityBytes: options.capacityBytes,
    compile,
    holder: unguardedCollections,
  });
  opened = host;
  const staged = createLocalStagedApps({
    workspaceId: "w",
    workspaceRoot,
    assertCurrent() {},
    compile: compileClosedApp,
    preflightCreate: (input) => host.preflightCreate(input),
    tryApprovedArtifacts: async (datasetId) => {
      if (!options.lookupApproved) return null;
      try {
        return host.approvedArtifacts(datasetId);
      } catch {
        return null;
      }
    },
    prepareCreate: (input) => host.prepare(input),
    discardCreate: (id) => host.discard(id),
    prepareMigrationCandidate: (input) => host.prepareMigrationCandidate(input),
    approveMigrationCandidate: (input) => host.approveMigrationCandidate(input),
    discardMigrationCandidate: (input) => host.discardMigrationCandidate(input),
    admitApp: async () => ({ window: true }),
    activateApp: (prepared, signal, by) => host.apps.activate(prepared, signal, by),
    withExclusiveDatasets: host.withExclusiveDatasets,
  });
  return { workspaceRoot, host, staged };
}
