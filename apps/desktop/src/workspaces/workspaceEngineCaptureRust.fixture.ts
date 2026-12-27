import { rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { expect, vi } from "vitest";
import * as Y from "yjs";
import { VersionedLiveAdapter, isWorkspaceUpdatingRefusal } from "@dohc/workspace-engine-client";
import {
  createWorkspaceEngineCapture,
  type WorkspaceEngineCaptureFailure,
  type WorkspaceEngineCaptureOptions,
} from "./workspaceEngineCapture";
import { requireEngineBinaryOrSkip } from "../testing/engineBinary";
import {
  createRealDaemonLifecycle,
  createRealDaemonWorkspaceSessions,
  REAL_DAEMON_DEADLINE_MS,
} from "../testing/realDaemonWorkspaceSessions";
import { createTestScratch } from "./testTemp";
import { listLiveDraftRecovery, workspaceDraftStore } from "./liveDraftRecovery";
import { waitForPathMoments } from "./waitForPathMoments";

// The person a restore names, as desktop main reads them.
export const RESTORER = { kind: "human", humanId: "local-person" } as const;

export const engine = requireEngineBinaryOrSkip();

// Another app holds the
// `.md` open without FILE_SHARE_DELETE, so every attempt to replace it fails
// with a sharing violation. An ACL cannot model this — the workspace folder
// grants FILE_DELETE_CHILD, which lets the replace through a deny-write ACE on
// the file itself.
export async function holdWithoutShareDelete(
  absolute: string,
  share: "Read" | "None" = "Read",
): Promise<() => Promise<void>> {
  const script =
    `$ErrorActionPreference='Stop';$f=[System.IO.File]::Open('${absolute.replace(/'/g, "''")}','Open','ReadWrite','${share}');` +
    "Write-Output 'held';[Console]::In.ReadLine()|Out-Null;$f.Close()";
  const child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    let seen = "";
    child.stdout.on("data", (chunk: Buffer) => {
      seen += chunk.toString();
      if (seen.includes("held")) resolve();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      seen += chunk.toString();
    });
    child.on("exit", () => reject(new Error(`holder exited: ${seen}`)));
    child.on("error", reject);
  });
  return async () => {
    child.stdin.write("\n");
    await new Promise<void>((resolve) => child.on("exit", () => resolve()));
  };
}

// A capture on its own real engine, with the reads desktop main bases two
// workspace notices on. `health` first has the engine scan the
// folder, so it counts a change whether or not the watcher has reported it.
// Then it reads the newest moment as the shell does, which waits for capture
// to settle and answers "still updating" while History is still updating.
// Last, it answers the outcome of the first health poll, which raises History
// paused unless it is null.
export async function openRealCapture(
  workspaceId: string,
  options: Partial<WorkspaceEngineCaptureOptions> = {},
  existingRoot?: string,
  maxRestarts = 0,
) {
  const root = existingRoot ?? (await createTestScratch(`dohc-${workspaceId}-`));
  const workspace = { workspaceId, rootPath: root, attachmentId: Symbol(workspaceId) };
  const lifecycle = createRealDaemonLifecycle({ command: engine.require(), maxRestarts });
  await lifecycle.start();
  const sessions = createRealDaemonWorkspaceSessions(lifecycle);
  const outcomes: WorkspaceEngineCaptureFailure[] = [];
  const capture = createWorkspaceEngineCapture({
    ...workspace,
    rustEngineSessions: sessions,
    onError: () => undefined,
    ...options,
    onCaptureOutcome: (failure) => outcomes.push(failure),
  });
  const health = async () => {
    await sessions.run(workspace, ({ client, workspace: handle }) =>
      new VersionedLiveAdapter(client, handle, { workspaceId }).reconcileCapture(),
    );
    const newestMoment = await capture.listMoments({ limit: 1 }).then(
      () => "read",
      (error: unknown) => {
        if (isWorkspaceUpdatingRefusal(error)) return "still updating";
        throw error;
      },
    );
    capture.start();
    await vi.waitFor(() => expect(outcomes).not.toEqual([]), { timeout: REAL_DAEMON_DEADLINE_MS });
    return { newestMoment, health: outcomes[0] };
  };
  const stop = async () => {
    await capture.stop().catch(() => undefined);
    await sessions.closeAll().catch(() => undefined);
    await lifecycle.stop().catch(() => undefined);
  };
  const withEngine = <T>(run: (engine: VersionedLiveAdapter) => Promise<T>) =>
    sessions.run(workspace, ({ client, workspace: handle }) =>
      run(new VersionedLiveAdapter(client, handle, { workspaceId })),
    );
  return {
    root,
    sessions,
    capture,
    health,
    stop,
    withEngine,
    workspaceId,
    attachmentId: workspace.attachmentId,
    stopEngine: () => lifecycle.stop(),
    // Kills the engine, so it cannot finish anything it still had to do. It
    // starts again when the capture allows restarts.
    killEngine: () => lifecycle.currentClient().closeUnresponsive?.(),
  };
}

// The editor's part of an open note: its Y.Doc, the save states main
// reports, and what main says when the file changed outside dohc.
export async function openNote(
  capture: Pick<Awaited<ReturnType<typeof openRealCapture>>["capture"], "openYDocSession">,
) {
  const editor = new Y.Doc();
  const states: string[] = [];
  const changedOutside: boolean[] = [];
  const session = await capture.openYDocSession({
    path: "note.md",
    contentKind: "plaintext",
    onRemoteUpdate: (update) => Y.applyUpdate(editor, update),
    onSaveState: (state) => states.push(state),
    onChangedOutside: (unsaved) => changedOutside.push(unsaved),
  });
  Y.applyUpdate(editor, session.initialUpdate);
  const type = (text: string) => {
    const vector = Y.encodeStateVector(editor);
    editor.getText("plainText").insert(0, text);
    session.applyLocalUpdate(Y.encodeStateAsUpdate(editor, vector));
  };
  return {
    editor,
    session,
    states,
    changedOutside,
    type,
    text: () => editor.getText("plainText").toString(),
  };
}

export const RECOVERED_COPY = /^note \(recovered [0-9a-f]{4}\)\.md$/;

// An open document whose file was deleted outside dohc. The engine
// refuses every save over the missing file, so nothing writes it back until
// the person chooses Save it again. Drafts go to the app's real draft store.
export async function openDeletedDocument() {
  const draftStore = await createTestScratch("dohc-deleted-file-drafts-");
  const workspaceId = "deleted-file-recorded";
  const store = workspaceDraftStore(draftStore, workspaceId, () => {});
  const { root, sessions, capture, health, stop } = await openRealCapture(workspaceId, {
    settleDebounceMs: 60_000,
    preserveUnsentState: store.preserveUnsentState,
    discardUnsentState: store.discardUnsentState,
  });
  const absolute = join(root, "note.md");
  const states: string[] = [];
  const drafts = async () =>
    (await listLiveDraftRecovery(draftStore, workspaceId)).map(
      ({ path, text }) => `${path}: ${text}`,
    );
  try {
    await writeFile(absolute, "base\n", "utf8");
    await waitForPathMoments(capture, "note.md", 1);
    const session = await capture.openYDocSession({
      path: "note.md",
      contentKind: "plaintext",
      onRemoteUpdate: () => undefined,
      onSaveState: (state) => states.push(state),
    });
    const editor = new Y.Doc();
    Y.applyUpdate(editor, session.initialUpdate);
    const type = (text: string) => {
      const before = Y.encodeStateVector(editor);
      editor.getText("plainText").insert(0, text);
      session.applyLocalUpdate(Y.encodeStateAsUpdate(editor, before));
    };
    type("saved\n");
    await session.settleNow();
    expect(await drafts()).toEqual([]);
    await rm(absolute);
    capture.observeFileEvents([{ path: "note.md", operation: "delete" }]);
    type("unsaved\n");
    await expect(session.settleNow()).rejects.toThrow("conflict-stale-target");
    expect(states.at(-1)).toBe("error");
    const text = () => editor.getText("plainText").toString();
    // A crash from here on keeps the text: the first refused save set it aside.
    await vi.waitFor(async () => expect(await drafts()).toEqual([`note.md: ${text()}`]));
    return { root, capture, session, sessions, absolute, states, type, text, drafts, health, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
