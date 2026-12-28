import {
  createWorkspaceEngineCapture,
  type WorkspaceEngineCaptureOptions,
} from "./workspaceEngineCapture";
import type { WorkspaceCaptureDecision, WorkspaceCaptureHooks } from "./workspaceActivity";
import type {
  AttachedEngineWorkspace,
  EngineWorkspaceSessions,
} from "@dohc/workspace-engine-client/daemon";

// The engine store is the workspace's sole history recorder, so the caller
// must supply its sessions.
export function captureForWorkspace(
  workspace: AttachedEngineWorkspace & {
    shareView: boolean;
  },
  hooks: WorkspaceCaptureHooks,
  rustEngineSessions: EngineWorkspaceSessions,
  captureOptions: Pick<
    WorkspaceEngineCaptureOptions,
    | "draftStamp"
    | "keepSession"
    | "settleDebounceMs"
    | "preserveUnsentState"
    | "discardUnsentState"
    | "onTextKept"
    | "hasRetainedLiveDraft"
    | "writeTypingCheckpoint"
    | "writeTypingCheckpointSync"
    | "onTypingCheckpointRecovered"
    | "retireTypingCheckpoint"
    | "waitForTypingRecovery"
    | "aroundVersionSwitch"
    | "onOutsideChangeTaken"
  > = {},
): WorkspaceCaptureDecision {
  // A shared view never gets a recorder: it is fed exclusively by
  // the share's filtered pull, and a watcher would re-journal materialized
  // files. At edit level too: the recipient's edits reach the engine because
  // the app writes them there itself.
  if (workspace.shareView) {
    return { capture: null, shareView: true };
  }
  return {
    shareView: false,
    capture: createWorkspaceEngineCapture({
      // onCaptureOutcome feeds the persistent notice when the engine store fails.
      ...hooks,
      workspaceId: workspace.workspaceId,
      rootPath: workspace.rootPath,
      attachmentId: workspace.attachmentId,
      rustEngineSessions,
      ...captureOptions,
    }),
  };
}

// The feature a refusal names when the workspace has no capture: the word
// the user's surface already shows, never an internal noun.
export type EngineFeature = "Versions" | "Chats" | "Collections" | "History" | "Automations";

// A workspace without a capture had its recorder fail to build at open. Main
// builds the recorder once per workspace per app session, so a restart is the
// step that retries it.
export function captureRefusal(feature: EngineFeature): string {
  return `dohc could not start ${feature} for this workspace. Restart dohc to try again.`;
}
