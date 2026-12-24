import { DROP_IMPORT_LIMITS } from "../../ipc/channels";
import { MAX_CANVAS_FILE_BYTES } from "../../workspaces/workspaceEngineCaptureLimits";
import { bridge } from "../bridge";
import { refuse } from "../reducedMotion";
import { importSkipLines } from "../shell/importSkips";
import { importStopSentence, namedPaths } from "../shell/importStop";
import type { CanvasContext, Point } from "./types";

/** Shakes the Add button for something that could not go on the canvas, which has no widget to shake. */
export const refuseAdd = () => refuse(document.querySelector(".cv-add-button"));

export async function importCanvasFiles(
  ctx: CanvasContext,
  files?: File[],
  at?: Point,
): Promise<void> {
  if (files && files.length > DROP_IMPORT_LIMITS.items) {
    refuseAdd();
    ctx.report(
      `You dropped ${files.length} items. Drop up to ${DROP_IMPORT_LIMITS.items} at a time.`,
    );
    return;
  }
  const problems: string[] = [];
  const droppedPaths: string[] = [];
  const images: File[] = [];
  if (files) {
    for (const file of files) {
      const [path] = bridge().getDroppedFilePaths([file]);
      if (path) droppedPaths.push(path);
      else if (/^image\/(png|jpeg|webp|gif|svg\+xml|avif|bmp)$/i.test(file.type)) images.push(file);
      else
        problems.push(`Save ${file.name || "this file"} to your device before dropping it here.`);
    }
    // Screenshots on the clipboard have bytes but no file on disk.
    const saved: string[] = [];
    for (const image of images) {
      // A larger one stays on this computer, which an import from disk asks about first.
      if (image.size > MAX_CANVAS_FILE_BYTES) {
        problems.push(
          `${image.name || "This image"} is over 10 MB. Save it to your device, then drop the file here.`,
        );
        continue;
      }
      try {
        const { generateAssetFilename } = await import("../editor/imagePaste");
        const bytes = new Uint8Array(await image.arrayBuffer());
        const relativePath =
          ctx.folder + "/" + generateAssetFilename(image.name, image.type, bytes);
        await bridge().writeWorkspaceAsset({ workspaceId: ctx.workspaceId, relativePath, bytes });
        saved.push(relativePath);
      } catch (cause) {
        refuseAdd();
        ctx.report(`Couldn’t add ${image.name || "this image"} to ${ctx.title}.`, cause);
      }
    }
    if (saved.length) {
      ctx.refresh();
      ctx.open(
        saved.map((path) => ({ kind: "file", path })),
        at,
      );
    }
    if (!droppedPaths.length) {
      if (problems.length) {
        refuseAdd();
        ctx.report(problems.join(" "));
      }
      return;
    }
  }
  let result;
  try {
    result = await bridge().importWorkspaceFiles({
      workspaceId: ctx.workspaceId,
      targetDir: ctx.folder,
      canvas: true,
      ...(files && { droppedPaths }),
    });
  } catch (cause) {
    ctx.refresh();
    ctx.report(
      [
        `Could not confirm the import to ${ctx.title}. Check Files before trying again.`,
        ...problems,
      ].join(" "),
      cause,
    );
    return;
  }
  const { imported, folders, skipped, skippedSources, stop, interrupted } = result;
  if (imported.length || folders?.length || interrupted) ctx.refresh();
  if (imported.length)
    ctx.open(
      imported.map((path) => ({ kind: "file", path })),
      at,
    );
  if (stop) problems.push(importStopSentence(stop));
  if (interrupted) problems.push("Check Files and import only the missing items.");
  if (skipped) {
    const { lines, lastLine } = importSkipLines(skipped, skippedSources ?? []);
    problems.push(...lines);
    if (lastLine) problems.push(lastLine);
    if (!lines.length) problems.push(`Skipped ${skipped} ${skipped === 1 ? "item" : "items"}.`);
  }
  const copied = imported.length
    ? `Copied ${namedPaths(imported)}.`
    : folders?.length
      ? `Created ${namedPaths(folders)}.`
      : "";
  if (problems.length) {
    refuseAdd();
    ctx.report([copied, ...problems].filter(Boolean).join(" "));
  } else if (!imported.length && copied) ctx.notice(copied);
}
