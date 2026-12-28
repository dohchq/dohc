import { hasEngineIgnoredSegment } from "@dohc/workspace-core";
import { z } from "zod";

// How many paths one activity ping may name before it stops being a useful
// hint and the payload omits it ("refresh broadly", which makes the renderer
// reload every canvas and drop its file listing). Agents write tens to a few
// hundred files inside one 100 ms window, so the cap sits above those bursts
// while a ping stays a few KB. One constant for the schema, the broadcaster,
// and the capture aggregation. The daemon truncates each capture event at its
// own, smaller cap (MAX_EVENT_PATHS in crates/dohc-workspace-engine), and a
// truncated event still refreshes broadly.
export const MAX_ACTIVITY_EVENT_PATHS = 512;

// What one workspace-activity ping says happened. Main already filters the
// send by each window's active workspace, so `workspaceId` is context for a
// path-scoped refresh, not an authorization fact. Absent workspaceId = a
// global event (logout, registry change, daemon relaunch) delivered to every
// window. `paths` is a bounded hint from the daemon's capture payload; a
// batch too large to enumerate omits it and means "refresh broadly".
export const WorkspaceActivityEvent = z
  .object({
    workspaceId: z.string().min(1).optional(),
    paths: z.array(z.string()).max(MAX_ACTIVITY_EVENT_PATHS).optional(),
    // When a batch also held activity without paths, `paths` is omitted and
    // these name the files it did report.
    namedPaths: z.array(z.string()).max(MAX_ACTIVITY_EVENT_PATHS).optional(),
    pathSetChanged: z.boolean().optional(),
    summaryChanged: z.literal(true).optional(),
    chatChanged: z.literal(true).optional(),
    liveDocumentStopped: z.string().min(1).optional(),
    // The server holds a change this person's agent made to a share: pull it.
    pullShare: z.literal(true).optional(),
  })
  .strict();
export type WorkspaceActivityEvent = z.infer<typeof WorkspaceActivityEvent>;

// Shared by main's complete-listing cache and the renderer's activity
// debounce. Keeping this decision beside the event prevents either side from
// broadening its idea of a visible path without the other.
export function activityPathsAffectWorkspaceListing(
  paths: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  return paths.some(
    (path) =>
      isWorkspaceVisibilityPolicyPath(path, platform) || !hasEngineIgnoredSegment(path, platform),
  );
}

export function isWorkspaceVisibilityPolicyPath(path: string, platform: NodeJS.Platform): boolean {
  return (platform === "win32" ? path.toLowerCase() : path) === ".dohc/visibility.toml";
}

// An activity ping must never be dropped on a schema failure: under-notifying is the staleness bug the channel exists to
// prevent. A malformed payload degrades to the global, payload-free ping.
export function parseWorkspaceActivityEventForIpc(value: unknown): WorkspaceActivityEvent {
  const parsed = WorkspaceActivityEvent.safeParse(value);
  return parsed.success ? parsed.data : {};
}
