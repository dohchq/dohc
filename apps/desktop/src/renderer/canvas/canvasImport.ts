import { DROP_IMPORT_LIMITS } from "../../ipc/channels";
import { bridge } from "../bridge";
import { importSkipLines } from "../shell/importSkips";
import { importStopSentence, namedPaths } from "../shell/importStop";
import type { CanvasContext, Point } from "./types";

export async function importCanvasFiles(
  ctx: CanvasContext,
  files?: File[],
  at?: Point,
): Promise<void> {
  if (files && files.length > DROP_IMPORT_LIMITS.items) {
    ctx.report(
      `You dropped ${files.length} items. Drop up to ${DROP_IMPORT_LIMITS.items} at a time.`,
    );
    return;
  }
  const problems: string[] = [];
  const droppedPaths: string[] = [];
  if (files) {
    for (const file of files) {
      const [path] = bridge().getDroppedFilePaths([file]);
      if (path) droppedPaths.push(path);
      else
        problems.push(`Save ${file.name || "this file"} to your device before dropping it here.`);
    }
    if (!droppedPaths.length) {
      if (problems.length) ctx.report(problems.join(" "));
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
  if (problems.length) ctx.report([copied, ...problems].filter(Boolean).join(" "));
  else if (!imported.length && copied) ctx.notice(copied);
}
