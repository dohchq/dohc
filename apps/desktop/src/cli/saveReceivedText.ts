import { isUtf8 } from "node:buffer";
import type { CliFileWrite, CliResultByVerb } from "@dohc/cli/protocol";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import { isTextMediaType, mediaTypeForPath } from "@dohc/workspace-fs";
import { WriteWorkspaceTextResult } from "../ipc/bridgeContract";
import type { ShareViewFiles } from "../workspaces/shareViewFiles";
import {
  resolveWorkspaceFile,
  withStaleSensitiveWorkspaceOperation,
} from "../workspaces/workspaceAssets";
import { decodeFileWriteContent } from "../workspaces/workspaceFileWrites";
import {
  WORKSPACE_TEXT_EDITOR_MAX_BYTES,
  workspaceTextLimitReason,
} from "../workspaces/workspaceTextLimits";

// Lists have their own operations. A save must never enter direct Collection delivery,
// change an app's source, or replace a live document or its layout.
function ordinaryText(path: string, paths: string[]) {
  if (liveDocumentKindForPath(path) || !isTextMediaType(mediaTypeForPath(path), path)) return false;
  if (
    /(?:^|\/)(?:\.dohc-access|canvas\.dohc\.json|automations\.yaml|collection\.yaml|dataset\.json)$/iu.test(
      path,
    )
  )
    return false;
  return !paths.some((entry) => {
    const slash = entry.lastIndexOf("/");
    return (
      path.startsWith(entry.slice(0, slash + 1)) &&
      /^(?:collection\.yaml|dataset\.json|app\.publish\.json|package\.json|index\.html|dohc\.json)$/iu.test(
        entry.slice(slash + 1),
      )
    );
  });
}

export async function saveReceivedText(
  workspace: { workspaceId: string; rootPath: string },
  file: CliFileWrite,
  files: Pick<ShareViewFiles, "read" | "change" | "list">,
  check: () => Promise<{ access: string; paths: string[]; assertCurrent(): void }>,
): Promise<CliResultByVerb["fileWrite"]> {
  const { path, expectedSha256 } = file;
  const bytes = decodeFileWriteContent(file.contentBase64);
  if (bytes.length > WORKSPACE_TEXT_EDITOR_MAX_BYTES)
    throw new Error(workspaceTextLimitReason(bytes.length));
  if (!isUtf8(bytes) || bytes.includes(0)) throw new Error("Save UTF-8 text in the shared file.");
  if (!expectedSha256 || file.createOnly)
    throw new Error("Read the file first and pass its expectedSha256.");
  return withStaleSensitiveWorkspaceOperation(workspace.rootPath, async (lease) => {
    const { access, paths, assertCurrent } = await check();
    if (access !== "edit" || !paths.includes(path))
      throw new Error(
        "Choose an existing ordinary text file on a canvas where you have Edit access.",
      );
    const target = { kind: "standalone" as const, workspaceId: workspace.workspaceId };
    // A local collision can hide an app or list marker from the projected paths.
    const all = await files.list(target, { under: path.split("/")[0] });
    if (
      !ordinaryText(
        path,
        all.files.map((entry) => entry.path),
      )
    )
      throw new Error("Choose an ordinary text file outside apps and lists.");
    if ((await resolveWorkspaceFile(workspace.rootPath, path)).resolvedPath !== path)
      throw new Error("Use the file's own path.");
    const before = await files.read(target, { kind: "asset", path });
    if (
      before.kind !== "asset" ||
      !isUtf8(before.bytes) ||
      before.bytes.includes(0) ||
      before.bytes.length > WORKSPACE_TEXT_EDITOR_MAX_BYTES
    )
      throw new Error("Choose a file you can open as text in dohc.");
    assertCurrent();
    const outcome = await files.change(
      lease,
      target,
      { kind: "save", path, text: bytes.toString("utf8"), expectedContentHash: expectedSha256 },
      assertCurrent,
    );
    if (outcome.status !== "committed")
      throw new Error("Refresh the shared copy to check whether the change was saved.");
    const saved = WriteWorkspaceTextResult.parse(outcome.value);
    if (saved.status === "conflict")
      return {
        ok: false,
        path,
        currentSha256: saved.currentContentHash,
        reason: "This file changed. Read it again before saving.",
      };
    return {
      ok: true,
      written: [path],
      recipientCopy:
        "Saved in your copy only. Use Send changes in dohc to ask the owner to review your changes.",
    };
  });
}
