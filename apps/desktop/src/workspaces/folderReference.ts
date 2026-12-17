import type { AddressedDatasetDescription } from "@dohc/cli/dataset";
import type { CliLinkTarget } from "@dohc/cli/protocol";
import type { WorkTargetInput } from "@dohc/workspace-engine-client/daemon";
import {
  isSharedWithMePath,
  validateUserReadPath,
} from "@dohc/workspace-contracts/workspace-paths";
import type { CurrentWorkTarget } from "../ipc/bridgeContract";

type FolderTarget = CurrentWorkTarget | Extract<CliLinkTarget, { kind: "path" }>;

export async function missingAsNull<T>(make: () => Promise<T>): Promise<T | null> {
  try {
    return await make();
  } catch (error) {
    if (error instanceof Error && error.message === "work-target-not-found") return null;
    throw error;
  }
}

// Import, and a Library that lists apps from disk, can run before the watcher sees
// new files. Try a file or app once more after the engine captures them, and
// mint references only for what it captured.
export async function makeAfterCapture<T>(
  target: CurrentWorkTarget,
  make: () => Promise<T | null>,
  capture: () => Promise<unknown>,
): Promise<T | null> {
  const made = await make();
  if (made || target.kind === "data") return made;
  await capture();
  return await make();
}

// The CLI can infer an app or a single Collection from its folder. An explicit
// table or record must never fall back to something else at that path.
export async function makeFolderReference(
  target: FolderTarget,
  host: {
    make(input: WorkTargetInput): Promise<string>;
    describe(
      datasetPath: string,
      expectedDatasetId?: string,
    ): Promise<AddressedDatasetDescription | null>;
  },
) {
  const path = target.kind === "data" ? target.datasetPath : target.path;
  if (
    path &&
    (isSharedWithMePath(path) || !validateUserReadPath(path, { platform: process.platform }).ok)
  )
    throw new Error("Choose a folder in the owning workspace.");
  if (target.kind === "file") {
    const reference = await missingAsNull(() => host.make({ kind: "file", path }));
    return reference ? { kind: "file" as const, reference } : null;
  }
  const child = (name: string) => (path ? `${path}/${name}` : name);
  const infer =
    target.kind === "path" && target.recordId === undefined && target.tableId === undefined;
  if (target.kind === "app" || infer) {
    // The same markers as discoverSites. dohc.json alone may name a workflow.
    for (const marker of ["app.publish.json", "index.html"]) {
      const reference = await missingAsNull(() => host.make({ kind: "app", path: child(marker) }));
      if (reference) return { reference, kind: "app" as const };
    }
    if (target.kind === "app") return null;
  }
  const dataset = await host.describe(
    target.kind === "data" ? path : child("dataset.json"),
    target.kind === "data" ? target.expectedDatasetId : undefined,
  );
  if (!dataset || dataset.archived) return null;
  const { datasetId, tables } = dataset;
  if (target.kind === "data" && datasetId !== target.expectedDatasetId) return null;
  if (target.tableId === undefined && tables.length > 1)
    throw new Error(
      `${path || "This folder"} holds ${tables.length} Collections, and a link names one. Choose a table by its ID.`,
    );
  const table =
    target.tableId === undefined ? tables[0] : tables.find((t) => t.tableId === target.tableId);
  if (!table) return null;
  const { recordId } = target;
  const { tableId } = table;
  if (recordId !== undefined)
    return {
      reference: await host.make({ kind: "transactionalRecord", datasetId, tableId, recordId }),
      kind: "record" as const,
    };
  return {
    reference: await host.make({ kind: "transactionalCollection", datasetId, tableId }),
    kind: "collection" as const,
  };
}
