import { activityAffectsFiles } from "./bridgeConstants";
import { MAX_ACTIVITY_EVENT_PATHS, type WorkspaceActivityEvent } from "./bridgeContract";
import { CHANNELS } from "./channels";

// What a call site knows about the activity it reports. `workspaceId` scopes
// the send to windows with that workspace active. No scope means a genuinely global event (logout, registry change,
// daemon relaunch) that every window must hear.
export interface WorkspaceActivityScope {
  workspaceId: string;
  paths?: readonly string[];
  namedPaths?: readonly string[];
  pathSetChanged?: boolean;
  summaryChanged?: true;
  chatChanged?: true;
  liveDocumentStopped?: string;
  pullShare?: true;
}

/** Independent capture and observation wakes share one bounded IPC window. */
export function coalesceWorkspaceActivity(
  send: (scope?: WorkspaceActivityScope) => void,
  delayMs = 100,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let global = false;
  const pending = new Map<
    string,
    Omit<WorkspaceActivityScope, "workspaceId" | "paths"> & {
      paths: Set<string> | null;
      unnamed: boolean;
      chatOnly: boolean;
    }
  >();
  const flush = () => {
    timer = undefined;
    const scopes = [...pending];
    pending.clear();
    if (global) {
      global = false;
      send();
      return;
    }
    for (const [workspaceId, entry] of scopes) {
      const paths = entry.paths?.size ? [...entry.paths] : undefined;
      send({
        workspaceId,
        ...(entry.chatOnly
          ? { paths: [] }
          : !paths
            ? {}
            : entry.unnamed
              ? { namedPaths: paths }
              : { paths }),
        ...(entry.pathSetChanged !== undefined ? { pathSetChanged: entry.pathSetChanged } : {}),
        ...(entry.summaryChanged ? { summaryChanged: true } : {}),
        ...(entry.chatChanged ? { chatChanged: true } : {}),
      });
    }
  };
  return (scope?: WorkspaceActivityScope): void => {
    if (!scope) global = true;
    else {
      const affectsFiles = activityAffectsFiles(scope);
      let entry = pending.get(scope.workspaceId);
      if (!entry) {
        entry = {
          paths: new Set(),
          unnamed: false,
          pathSetChanged: scope.pathSetChanged,
          chatOnly: !affectsFiles,
        };
        pending.set(scope.workspaceId, entry);
      } else if (affectsFiles && entry.chatOnly) {
        entry.chatOnly = false;
        entry.pathSetChanged = scope.pathSetChanged;
      } else if (affectsFiles) {
        if (entry.pathSetChanged === true || scope.pathSetChanged === true) {
          entry.pathSetChanged = true;
        } else if (entry.pathSetChanged === undefined || scope.pathSetChanged === undefined) {
          entry.pathSetChanged = undefined;
        }
      }
      if (scope.summaryChanged) entry.summaryChanged = true;
      if (scope.chatChanged) entry.chatChanged = true;
      // Activity without paths makes the batch broad, but the paths other
      // activity named still travel as `namedPaths`.
      if (affectsFiles && !scope.paths?.length) entry.unnamed = true;
      if (entry.paths && scope.paths)
        for (const path of scope.paths) {
          entry.paths.add(path);
          if (entry.paths.size > MAX_ACTIVITY_EVENT_PATHS) {
            entry.paths = null;
            entry.unnamed = true;
            break;
          }
        }
    }
    if (!timer) {
      timer = setTimeout(flush, delayMs);
      timer.unref?.();
    }
  };
}

interface ActivityWindow {
  webContents: {
    id: number;
    send(channel: string, payload: unknown): void;
  };
}

export function workspaceActivityPayload(scope?: WorkspaceActivityScope): WorkspaceActivityEvent {
  if (!scope) return {};
  const paths = !activityAffectsFiles(scope)
    ? []
    : scope.paths && scope.paths.length > 0 && scope.paths.length <= MAX_ACTIVITY_EVENT_PATHS
      ? [...scope.paths]
      : undefined;
  return {
    workspaceId: scope.workspaceId,
    ...(paths ? { paths } : {}),
    ...(scope.namedPaths?.length && scope.namedPaths.length <= MAX_ACTIVITY_EVENT_PATHS
      ? { namedPaths: [...scope.namedPaths] }
      : {}),
    ...(scope.pathSetChanged !== undefined ? { pathSetChanged: scope.pathSetChanged } : {}),
    ...(scope.summaryChanged ? { summaryChanged: true } : {}),
    ...(scope.chatChanged ? { chatChanged: true } : {}),
    ...(scope.liveDocumentStopped ? { liveDocumentStopped: scope.liveDocumentStopped } : {}),
    ...(scope.pullShare ? { pullShare: true } : {}),
  };
}

// One send decision for the workspace-activity channel: a scoped event
// reaches only windows whose active workspace matches; a global event reaches
// every window; a summaryChanged event reaches non-matching windows with only
// `{ workspaceId, summaryChanged: true }` so foreign file/chat fields never
// leak into or trigger refreshes on unrelated workspaces.
export function broadcastWorkspaceActivity(options: {
  windows: Iterable<ActivityWindow>;
  activeWorkspaceIdOf: (webContentsId: number) => string | undefined;
  scope?: WorkspaceActivityScope;
}): void {
  const payload = workspaceActivityPayload(options.scope);
  const foreignSummary = options.scope?.summaryChanged
    ? { workspaceId: options.scope.workspaceId, summaryChanged: true as const }
    : null;
  for (const win of options.windows) {
    if (
      options.scope &&
      options.activeWorkspaceIdOf(win.webContents.id) !== options.scope.workspaceId
    ) {
      if (foreignSummary) win.webContents.send(CHANNELS.workspaceActivity, foreignSummary);
      continue;
    }
    win.webContents.send(CHANNELS.workspaceActivity, payload);
  }
}
