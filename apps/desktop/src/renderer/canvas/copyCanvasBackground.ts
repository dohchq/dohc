import type { CanvasBackgroundPaths } from "@dohc/workspace-contracts/canvas";
import { bridge } from "../bridge";

/** Gives another canvas in this home its own copy of a background. */
export async function copyCanvasBackground(
  workspaceId: string,
  { page, picture }: CanvasBackgroundPaths,
  folder: string,
) {
  const into = (path: string) => folder + path.slice(path.lastIndexOf("/"));
  if (picture)
    await bridge().writeWorkspaceAsset({
      workspaceId,
      relativePath: into(picture),
      copyOf: picture,
    });
  if (page) {
    const file = await bridge().readWorkspaceText({ workspaceId, relativePath: page });
    if (file.truncated) throw new Error("The background is over 2 MB.");
    await bridge().createWorkspaceFile({
      workspaceId,
      relativePath: into(page),
      initialText: file.text,
      exclusive: true,
    });
  }
}
