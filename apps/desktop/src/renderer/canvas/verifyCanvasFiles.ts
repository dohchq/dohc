import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { isMain } from "../../canvasLayout";
import { bridge } from "../bridge";
import { canLinkInRoom } from "./CanvasRoom";
import { isPlacedFile, type PlacedFile } from "./storyFiles";
import type { CanvasContext } from "./types";

export async function verifyCanvasFiles(
  ctx: CanvasContext,
  files: readonly PlacedFile[],
  signal: AbortSignal,
  purpose: "play" | "export" | "board",
) {
  if (
    !ctx.directOpen ||
    ctx.openVersion ||
    !canLinkInRoom(ctx.channel) ||
    !files.length ||
    !files.every(isPlacedFile)
  )
    throw Error("Choose files on a private local canvas in Main.");
  const { workspaceId } = ctx;
  const [listing, { channels }, { activeVersionId }] = await Promise.all([
    bridge().listWorkspaceFiles({ workspaceId }),
    bridge().listChatChannels({ workspaceId, localOnly: true, omitFileThreads: true }),
    bridge().listWorkspaceVersions({ workspaceId }),
  ]);
  signal.throwIfAborted();
  const room = channels.find((entry) => entry.id === ctx.channel.id);
  const { visibility } = listing;
  if (activeVersionId !== "main" || !room || !canLinkInRoom(room) || visibility.status !== "ready")
    throw Error("Couldn’t confirm this canvas is private and available. Open it again to check.");
  const visible = prepareVisibilityPolicy(visibility.rules, visibility.ignoresCase);
  const present = new Set(
    listing.files
      .filter((f) => f.kind === "file" && visible(f.path).visibility === "visible")
      .map((f) => f.path),
  );
  for (let i = 0; i < files.length; i += 16) {
    signal.throwIfAborted();
    const batch = files.slice(i, i + 16);
    const { links } = await bridge().describeWorkReferences({
      workspaceId,
      references: batch.map((p) => p.reference),
    });
    signal.throwIfAborted();
    for (const {
      reference,
      source: { path },
    } of batch) {
      const link = links.find((l) => l.reference === reference);
      const policy = visible(path);
      if (policy.visibility !== "visible")
        throw Error("A file is no longer visible. Check the canvas and choose again.");
      if (purpose !== "play" && policy.export !== "included")
        throw Error(
          "This home leaves “" +
            fileDisplayName(path) +
            "” out of exports. " +
            (purpose === "board"
              ? "Uncheck it under Files and try again."
              : "Deselect it and try again."),
        );
      if (
        !present.has(path) ||
        link?.open?.to !== "file" ||
        link.open.path !== path ||
        !isMain(link.versionId)
      )
        throw Error("A file moved or became unavailable. Check the canvas and choose again.");
    }
  }
  // Keep uses this same listing to check the new page's name and privacy.
  return { present, policy: visible, folders: listing.folders ?? ctx.folders };
}
