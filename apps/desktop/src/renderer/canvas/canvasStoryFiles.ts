import lastShift from "../../../../../examples/after-dark/01 Last shift.md?raw";
import midnight from "../../../../../examples/after-dark/02 Midnight.svg?raw";
import sunrise from "../../../../../examples/after-dark/03 Sunrise.svg?raw";
import stayLate from "../../../../../examples/after-dark/04 Stay late.md?raw";
import comeEarly from "../../../../../examples/after-dark/05 Come early.md?raw";
import { isPathTaken, isUnanswered } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import type { CanvasContext } from "./types";

const files = [
  ["01 Last shift.md", lastShift],
  ["02 Midnight.svg", midnight],
  ["03 Sunrise.svg", sunrise],
  ["04 Stay late.md", stayLate],
  ["05 Come early.md", comeEarly],
] as const;

export const nightPicture = "data:image/svg+xml," + encodeURIComponent(midnight);
export const morningPicture = "data:image/svg+xml," + encodeURIComponent(sunrise);

export async function createStory(ctx: CanvasContext, signal: AbortSignal) {
  const { workspaceId } = ctx;
  const base = ctx.folder + "/Table for Two";
  const used = new Set(ctx.folders);
  let folder = base;
  // Only a definite collision can pick another name. Never adopt an existing
  // folder, even an empty one left behind by an interrupted request.
  for (let n = 1; ; n++) {
    signal.throwIfAborted();
    folder = n === 1 ? base : base + " " + n;
    if (used.has(folder)) continue;
    try {
      const result = await bridge().createWorkspaceFolder({
        workspaceId,
        relativePath: folder,
        exclusive: true,
      });
      folder = result.path;
      break;
    } catch (error) {
      if (isPathTaken(error)) continue;
      if (isUnanswered(error))
        throw Error(
          `Could not confirm the new folder. Check Files for “${folder}” before trying again.`,
        );
      throw Error(ipcErrorMessage(error, "Could not make a folder for the story."));
    }
  }

  const paths: string[] = [];
  for (const [name, initialText] of files) {
    signal.throwIfAborted();
    const target = { workspaceId, relativePath: folder + "/" + name, expectedVersionId: "main" };
    try {
      const file = await bridge().createWorkspaceFile({ ...target, initialText, exclusive: true });
      paths.push(file.path);
    } catch (error) {
      signal.throwIfAborted();
      // A lost reply can follow a successful write. Confirm the exact file
      // in Main before going on, without repeating the write or starting over.
      const uncertain = isUnanswered(error);
      if (uncertain) {
        const saved = await bridge()
          .readWorkspaceText(target)
          .catch(() => null);
        if (saved && !saved.truncated && !saved.notUtf8 && saved.text === initialText) {
          paths.push(target.relativePath);
          continue;
        }
      }
      const reason = uncertain
        ? `Could not confirm “${name}”.`
        : ipcErrorMessage(error, `Could not add “${name}”.`);
      throw Error(
        `${reason} ${paths.length} of ${files.length} files confirmed. Check “${folder}” in Files.`,
      );
    }
  }
  return paths;
}
