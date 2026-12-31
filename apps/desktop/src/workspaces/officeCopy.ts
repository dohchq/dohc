import { fromBufferPromise } from "yauzl";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { admitPath } from "./workspaceFileMoves";
import { resolveWorkspaceMaterializePath } from "./workspaceAssets";
import {
  historyPathAdmission,
  policyAdmitsNewPath,
  readWorkspaceEnginePolicy,
} from "./workspaceEnginePolicyFile";

const roots = {
  docx: "word/document.xml",
  xlsx: "xl/workbook.xml",
  pptx: "ppt/presentation.xml",
};

function officeFormat(path: string) {
  const ext = /\.(docx|xlsx|pptx)$/i.exec(path)?.[1]?.toLowerCase();
  if (!ext || isSharedWithMePath(path))
    throw new Error("Choose a Word, Excel or PowerPoint file in your own home.");
  return ext as keyof typeof roots;
}

// A workspace refresh can remove the original while its draft is open.
// Validate the name and folder even when the file no longer exists. A copy
// must never turn an excluded original into a tracked file or follow a link.
export async function officeDestination(rootPath: string, path: string, start = 1) {
  const format = officeFormat(path);
  const source = await admitPath(rootPath, path);
  const original = await resolveWorkspaceMaterializePath(rootPath, source.path);
  if (original.resolvedPath !== source.path || source.physical !== source.path)
    throw new Error("Choose the original Office file in its own folder.");
  const stem = source.path.slice(0, -5).replace(/ \(edited(?: \d+)?\)$/, "");
  if (!(await lstat(dirname(original.resolvedAbsolute))).isDirectory())
    throw new Error("The original folder is unavailable.");
  const policy = await readWorkspaceEnginePolicy(rootPath);
  const allowed = historyPathAdmission(policy);
  const excluded = "History cannot record this file and its copy. Check the folder and file rules.";
  if (!allowed(source.path)) throw new Error(excluded);
  // Both opening and saving check the first free name. Check for a disk
  // collision before resolving it so existing names with other casing and
  // links are skipped. A concurrent create still loses to createOnly.
  for (let n = start; n <= 1000; n++) {
    const sibling = `${stem} (edited${n === 1 ? "" : " " + n}).${format}`;
    if (sibling.toLowerCase() === source.path.toLowerCase()) continue;
    const occupied = await lstat(join(rootPath, sibling)).then(
      () => true,
      (error) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    if (occupied) continue;
    const copy = await resolveWorkspaceMaterializePath(rootPath, sibling);
    if (copy.resolvedPath !== sibling || !allowed(sibling) || !policyAdmitsNewPath(policy, sibling))
      throw new Error(excluded);
    return { path: sibling, target: copy.resolvedAbsolute, next: n + 1 };
  }
  throw new Error("All 1,000 edited copy names are taken. Rename one in Files first.");
}

export function checkOfficeSize(size: number) {
  if (size > MAX_VERSIONED_BINARY_FILE_BYTES)
    throw new Error(
      `Editing allows 10 MiB (10,485,760 bytes). This file is ${size.toLocaleString("en-US")} bytes.`,
    );
}

// Neither the frame nor the renderer supplies the destination. Only accept an
// Office package of the original kind. Inspect the directory without inflating it.
export async function checkOfficePackage(path: string, bytes: Uint8Array) {
  const root = roots[officeFormat(path)];
  checkOfficeSize(bytes.byteLength);
  const invalid = "Could not open this Office file. Check the original in its default app.";
  const zip = await fromBufferPromise(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    { lazyEntries: true },
  ).catch(() => {
    throw new Error(invalid);
  });
  try {
    if (zip.entryCount > 4096)
      throw new Error(`Editing allows 4096 archive entries. This file has ${zip.entryCount}.`);
    const seen = new Set<string>();
    let total = 0;
    for await (const item of zip.eachEntry()) {
      if (
        item.isEncrypted() ||
        seen.has(item.fileName) ||
        /(^|\/)vbaProject\.bin$/i.test(item.fileName)
      )
        throw new Error(invalid);
      total += item.uncompressedSize;
      seen.add(item.fileName);
    }
    if (total > 64 * 1024 * 1024)
      throw new Error(`Editing allows 64 MiB uncompressed. This file uses ${total} bytes.`);
    if (!seen.has(root) || !seen.has("[Content_Types].xml")) throw new Error(invalid);
  } finally {
    zip.close();
  }
}
