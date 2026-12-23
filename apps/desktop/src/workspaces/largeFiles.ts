import { basename } from "node:path";
import { isTextMediaType, mediaTypeForPath } from "@dohc/workspace-fs";
import type { ImportSkipReason } from "./workspaceFiles";
import {
  MAX_CANVAS_FILE_BYTES,
  MAX_LARGE_CANVAS_FILE_BYTES,
  WorkFileTooLargeError,
} from "./workspaceEngineCaptureLimits";

type LargeFiles = { enabled: boolean; paths: readonly string[] };

const isText = (path: string) => isTextMediaType(mediaTypeForPath(path), path);

/** Whether a file is too large to sync, but not too large to keep on this computer. */
export const staysHere = (path: string, bytes: number) =>
  bytes > MAX_CANVAS_FILE_BYTES && bytes <= MAX_LARGE_CANVAS_FILE_BYTES && !isText(path);

/** Why a canvas import leaves a file out for its size, or null. */
export function canvasSizeSkip(
  path: string,
  bytes: number,
  allowLarge: boolean,
): ImportSkipReason | null {
  if (bytes <= MAX_CANVAS_FILE_BYTES) return null;
  if (isText(path)) return "too-large-text-for-canvas";
  if (bytes > MAX_LARGE_CANVAS_FILE_BYTES) return "too-large-for-canvas";
  return allowLarge ? null : "large-declined";
}

export class LargeFileDeclinedError extends Error {
  constructor(name: string) {
    super(`${name} is over 10 MB and was not added.`);
    this.name = "LargeFileDeclinedError";
  }
}

/** The folder scan skips this file, so History could not keep it. */
export class LargeFileExcludedError extends Error {
  constructor(name: string) {
    super(
      `This workspace leaves ${name} out of History, so it can't go on a canvas. Rename or move it, then try again.`,
    );
    this.name = "LargeFileExcludedError";
  }
}

function refusal(error: unknown): string {
  const wire = (error as { wireError?: { message?: unknown } } | null)?.wireError?.message;
  return typeof wire === "string" ? wire : error instanceof Error ? error.message : "";
}

/**
 * Files too large to sync. The first one changes the workspace for good, so
 * the person is asked before it is copied or placed.
 */
export function createLargeFiles<Workspace extends { rootPath: string }, Window>(deps: {
  read(workspace: Workspace): Promise<LargeFiles | null>;
  // Checks `signal` before each attempt, since a busy engine is asked again.
  track(
    workspace: Workspace,
    input: { path: string; upgrade: boolean },
    signal: AbortSignal | undefined,
  ): Promise<unknown>;
  // Brings the engine up to date with the disk.
  capture(workspace: Workspace): Promise<unknown>;
  ask(window: Window): Promise<boolean>;
}) {
  // Files copied in after a yes, which then go on a canvas without a second question.
  const agreed = new Set<string>();
  const copy = ({ rootPath }: Workspace, path: string) => `${rootPath}\0${path}`;
  const asking = new Map<string, Promise<boolean>>();

  async function read(workspace: Workspace): Promise<LargeFiles> {
    const found = await deps.read(workspace);
    if (!found) throw new Error("The workspace engine is not running.");
    return found;
  }

  // A drop places its files at once, so they share one question.
  function agree({ rootPath }: Workspace, window: Window): Promise<boolean> {
    let answer = asking.get(rootPath);
    if (!answer) {
      answer = deps.ask(window).finally(() => asking.delete(rootPath));
      asking.set(rootPath, answer);
    }
    return answer;
  }

  return {
    /** Whether this workspace takes in large files, asking when it has none yet. */
    async allow(workspace: Workspace, window: Window): Promise<boolean> {
      return (await read(workspace)).enabled || (await agree(workspace, window));
    },

    /** The files an import brought in after `allow` said yes. */
    copied(workspace: Workspace, paths: readonly string[]): void {
      for (const path of paths) agreed.add(copy(workspace, path));
    },

    /**
     * Has the engine keep a large file before a widget points to it. Nothing
     * changes once `signal` aborts, even when the answer was yes.
     */
    async keep(
      workspace: Workspace,
      { path, bytes }: { path: string; bytes: number },
      window: Window,
      signal?: AbortSignal,
    ): Promise<void> {
      // A yes covers this placement only, so a small file can't keep one for later.
      const copiedAfterYes = agreed.delete(copy(workspace, path));
      if (bytes <= MAX_CANVAS_FILE_BYTES) return;
      if (!staysHere(path, bytes))
        throw new WorkFileTooLargeError(basename(path), bytes, isText(path));
      const { enabled, paths } = await read(workspace);
      if (paths.includes(path)) return;
      signal?.throwIfAborted();
      if (!enabled && !copiedAfterYes && !(await agree(workspace, window)))
        throw new LargeFileDeclinedError(basename(path));
      const track = async () => {
        signal?.throwIfAborted();
        await deps.track(workspace, { path, upgrade: !enabled }, signal);
      };
      try {
        await track();
      } catch (error) {
        if (refusal(error) === "large-file-excluded")
          throw new LargeFileExcludedError(basename(path));
        // The engine still holds the smaller file this one grew from.
        if (refusal(error) !== "large-file-replaces-synced") throw error;
        await deps.capture(workspace);
        await track();
      }
    },
  };
}
