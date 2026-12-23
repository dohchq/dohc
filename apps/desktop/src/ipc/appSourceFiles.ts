import { createHash } from "node:crypto";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { appGrantRefusal } from "@dohc/security-contract/app-grants";
import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { workspaceDestinationError } from "@dohc/workspace-contracts/workspace-paths";
import { validateUserMaterializePath } from "@dohc/workspace-core";
import { parseAppPublicationDeclaration } from "../workspaces/ownerAppPublication";

const mebibytes = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const MANIFEST = "app.publish.json";

export type SourceFile = { path: string; bytes: Uint8Array; sha256: string };

/** An app's files moved under `appRoot` from the folder that holds its manifest, each checked against its digest. */
function placeAppSource(appRoot: string, files: ReadonlyArray<SourceFile>) {
  const root =
    files
      .filter((file) => `/${file.path}`.endsWith(`/${MANIFEST}`))
      .map((file) => file.path.slice(0, -MANIFEST.length))
      .sort((a, b) => a.length - b.length)[0] ?? `${files[0]?.path.split("/", 1)[0]}/`;
  if (!files.length || files.some((file) => !file.path.startsWith(root)))
    throw new Error("This app's source spans more than one folder, so dohc cannot copy it.");
  return files.map((file) => {
    const rest = file.path.slice(root.length);
    if (!rest || !isShareablePath(`${appRoot}/${rest}`))
      throw new Error(`${file.path} is not a file dohc can copy.`);
    if (sha256(file.bytes) !== file.sha256)
      throw new Error(`${file.path} changed while dohc read it. Try again.`);
    return { path: `${appRoot}/${rest}`, rest, bytes: file.bytes };
  });
}

/**
 * Places an app's verified source at a new workspace folder, and refuses before anything is written when the
 * folder can't hold it or its app.publish.json can't be published there.
 */
export function promotedAppFiles(folder: string, files: ReadonlyArray<SourceFile>) {
  if (!isShareablePath(folder))
    throw new Error(`${folder} is not a folder dohc can copy an app into. Choose another.`);
  const placed = placeAppSource(folder, files);
  const seen = new Map<string, boolean>();
  for (const file of placed) {
    if (file.bytes.byteLength > MAX_VERSIONED_BINARY_FILE_BYTES)
      throw new Error(
        `${file.rest} is ${mebibytes(file.bytes.byteLength)} MiB. dohc copies app files up to ${MAX_VERSIONED_BINARY_FILE_BYTES / 1024 / 1024} MiB.`,
      );
    if (
      !validateUserMaterializePath(file.path, { platform: process.platform }).ok ||
      workspaceDestinationError(file.path, process.platform)
    )
      throw new Error(
        `${file.rest} has a name this computer can't save, so dohc can't copy this app.`,
      );
    const parts = pathCollisionKey(file.path).split("/");
    parts.forEach((_, index) => {
      const key = parts.slice(0, index + 1).join("/");
      const isFile = index === parts.length - 1;
      if (seen.has(key) && (isFile || seen.get(key)))
        throw new Error(
          "This app has names that differ only by case, which this computer can't keep apart.",
        );
      seen.set(key, isFile);
    });
  }
  const manifest = placed.find((file) => file.rest === MANIFEST);
  if (manifest) {
    const declared = parseAppPublicationDeclaration(manifest.bytes, folder, {
      folder: placed.map((file) => file.path),
    });
    const refused = appGrantRefusal("member", declared, false);
    if (refused) throw new Error(refused.reason);
    const outside = declared.inputs.find((path) => !path.startsWith(`${folder}/`));
    if (outside) throw new Error(`This app reads ${outside}, outside its own folder.`);
  }
  return placed.map(({ path, bytes }) => ({ path, bytes }));
}
