import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { hasIgnoredSegment, isDatabaseSidecar } from "@dohc/workspace-core";
import { assertSafeWorkspacePath } from "./metadata";

// The folder listing is separate from ingest, which reads the current bytes.
// Paths are workspace-relative. A missing or unreadable root is reported as ".".
export type WorkspaceScanFailure = {
  path: string;
  reason: string;
};

export type TolerantWorkspaceScan = {
  files: { path: string }[];
  failures: WorkspaceScanFailure[];
};

export async function scanWorkspaceFilesTolerant(rootDir: string): Promise<TolerantWorkspaceScan> {
  const files: TolerantWorkspaceScan["files"] = [];
  const failures: WorkspaceScanFailure[] = [];
  await scanDir(rootDir, rootDir, files, failures);
  return {
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
    failures: failures.sort((a, b) => a.path.localeCompare(b.path)),
  };
}

function scanFailureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function scanDir(
  rootDir: string,
  dir: string,
  files: TolerantWorkspaceScan["files"],
  failures: WorkspaceScanFailure[],
) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    const relativeDir = relative(rootDir, dir).replace(/\\/g, "/") || ".";
    failures.push({ path: relativeDir, reason: scanFailureReason(error) });
    return;
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    const relativePath = relative(rootDir, fullPath).replace(/\\/g, "/");
    if (hasIgnoredSegment(relativePath)) continue;
    if (entry.isDirectory()) {
      await scanDir(rootDir, fullPath, files, failures);
      continue;
    }
    if (!entry.isFile()) continue;
    if (isDatabaseSidecar(relativePath)) continue;
    try {
      files.push({ path: assertSafeWorkspacePath(relativePath) });
    } catch (error) {
      failures.push({ path: relativePath, reason: scanFailureReason(error) });
    }
  }
}
