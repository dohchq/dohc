import { DohcMark } from "@dohc/brand";
import { workspaceNameError } from "@dohc/workspace-contracts/workspace-paths";
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Cloud,
  Folder,
  FolderOpen,
  Link,
  Pencil,
} from "lucide-react";
import { hasBlockingModal } from "./modalFocus";
import { isComposingKey } from "./ui/keys";
import { PathLine } from "./ui/PathLine";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { bridge } from "./bridge";
import type { WorkspaceSummary as Workspace } from "../ipc/bridgeContract";
import { FolderSheets } from "./FolderSheets";
import { isCloudSyncFolderCancelled } from "../ipc/errorWords";
import { DEFAULT_WORKSPACE_FOLDER_NAME as DEFAULT_FOLDER_NAME } from "../ipc/bridgeContract";
import { ipcErrorMessage } from "./ipcError";
import { FieldError, GhostButton, PrimaryButton } from "./ui/controls";
import { useRequestSequence } from "./useRequestSequence";

function isWindows(): boolean {
  return bridge().platform === "win32";
}

// The main process hands back forward-slash roots even on Windows. Show the
// path the way the OS spells it; keep sending the forward-slash form back.
export function displayPath(path: string): string {
  return isWindows() ? path.replaceAll("/", "\\") : path;
}

// dohc creates the folder under the trimmed name, so that is the name it checks.
function folderNameError(name: string, platform: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Enter a workspace name.";
  if (trimmed === "." || trimmed === "..") return 'Choose a name other than "." or "..".';
  if (/[\\/]/.test(trimmed)) return "Use a name without slashes.";
  return workspaceNameError(trimmed, platform);
}

export function NewWorkspaceCard(props: {
  onWorkspaceReady: (workspace: Workspace) => void;
  canvasHome?: boolean;
  onOpenExisting?: () => Promise<void>;
  onOpenShare?: () => void;
  onJoinSynced?: () => void;
}) {
  const [root, setRoot] = useState<string | null>(null);
  const [folderName, setFolderName] = useState(DEFAULT_FOLDER_NAME);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  // A picked location shows once its suggested name arrives; until then
  // Create would use the location still on screen.
  const [placing, setPlacing] = useState(false);
  const nameField = useRef<HTMLInputElement>(null);
  const nameTyped = useRef(false);
  const changeButton = useRef<HTMLButtonElement>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  const [beforeEdit, setBeforeEdit] = useState<{
    root: string | null;
    name: string;
    typed: boolean;
  } | null>(null);
  const [opening, setOpening] = useState(false);
  // The default suggestion and the picker race for the same field. The
  // newest request wins: a slow default must not overwrite a folder the
  // person already chose.
  const rootRequests = useRequestSequence();

  // Shows the location with a suggested name no folder there has yet:
  // Windows and macOS take an old "personal" for "Personal", and Create
  // would open that folder. Without an answer, the name stays.
  async function placeAt(location: string, request: number): Promise<boolean> {
    if (!rootRequests.isCurrent(request)) return false;
    setPlacing(true);
    const name = nameTyped.current
      ? null
      : await bridge()
          .suggestWorkspaceFolderName({ rootPath: location, name: DEFAULT_FOLDER_NAME })
          .catch(() => null);
    if (!rootRequests.isCurrent(request)) return false;
    setPlacing(false);
    setRoot(location);
    if (name !== null && !nameTyped.current) setFolderName(name);
    return true;
  }

  function suggestDefaultRoot() {
    const request = rootRequests.next();
    void bridge()
      .getDefaultWorkspaceRoot()
      .then((suggested) => placeAt(suggested, request))
      .catch((cause) => {
        if (rootRequests.isCurrent(request)) setError(ipcErrorMessage(cause));
      });
  }

  useEffect(() => {
    // A share link can open a dialog in the same render as the first-run screen.
    if (!hasBlockingModal()) {
      nameField.current?.focus();
      nameField.current?.select();
      if (root) changeButton.current?.focus({ preventScroll: true });
    }
  }, [beforeEdit]);

  useEffect(() => {
    suggestDefaultRoot();
    // rootRequests is a stable ref holder.
  }, []);

  useLayoutEffect(() => {
    if (!nameTyped.current && document.activeElement === nameField.current)
      nameField.current?.select();
  }, [folderName]);

  async function chooseFolder() {
    const request = rootRequests.next();
    if (props.canvasHome) setPlacing(true);
    let picked: string | null = null;
    try {
      picked = await bridge().pickWorkspaceRoot();
    } catch (cause) {
      if (rootRequests.isCurrent(request)) setError(ipcErrorMessage(cause));
    }
    if (!rootRequests.isCurrent(request)) return;
    if (picked) {
      if (await placeAt(picked, request)) setError(null);
      return;
    }
    // Cancelled or failed: the location on screen stays. With nothing chosen
    // yet, the default this click retired must still arrive, or the card
    // stays stuck on "…".
    setPlacing(false);
    if (root === null) suggestDefaultRoot();
  }

  // Create waits for a location, never for a valid name: pressing it checks
  // the name and shows what to fix.
  const busy = creating || opening;
  const canCreate = root !== null && !placing && !busy;

  useEffect(() => {
    if (canCreate && document.activeElement === document.body && !hasBlockingModal())
      createButton.current?.focus({ preventScroll: true });
  }, [canCreate]);

  function checkName(): string | null {
    const found = folderNameError(folderName, window.dohcDesktop?.platform ?? "");
    setNameError(found);
    return found;
  }

  // A drive root or filesystem root already has a trailing separator.
  const rootPath = root
    ? `${root.replace(isWindows() ? /[\\/]$/u : /\/$/u, "")}/${folderName.trim()}`
    : null;

  async function createWorkspace() {
    if (!rootPath || !canCreate) return;
    if (checkName()) {
      nameField.current?.focus();
      return;
    }
    setCreating(true);
    setError(null);
    const request = rootRequests.current();
    try {
      const workspace = await bridge().createLocalWorkspace({ rootPath, kind: "personal" });
      if (!props.canvasHome || rootRequests.isCurrent(request)) props.onWorkspaceReady(workspace);
    } catch (cause) {
      if (!isCloudSyncFolderCancelled(cause)) setError(ipcErrorMessage(cause));
      setCreating(false);
    }
  }

  const path = rootPath && displayPath(rootPath);

  if (props.canvasHome) {
    function cancelEdit() {
      if (!beforeEdit) return;
      rootRequests.next();
      setPlacing(false);
      setRoot(beforeEdit.root);
      setFolderName(beforeEdit.name);
      nameTyped.current = beforeEdit.typed;
      setBeforeEdit(null);
      setNameError(null);
      setError(null);
      if (beforeEdit.root === null) suggestDefaultRoot();
    }

    function submitHome() {
      if (!beforeEdit) return void createWorkspace();
      if (!canCreate) return;
      if (checkName()) return nameField.current?.focus();
      setFolderName(folderName.trim());
      setError(null);
      setBeforeEdit(null);
    }

    const folderIcon = <span className="cv-folder-art" aria-hidden="true" />;
    const failure = (nameError || error) && (
      <p role="alert">
        {nameError || error}
        {!root && !placing && (
          <button
            type="button"
            className="cv-btn"
            onClick={() => {
              setError(null);
              suggestDefaultRoot();
            }}
          >
            Try again
          </button>
        )}
      </p>
    );
    return (
      <main className="cv-shell cv-first-run" data-platform={bridge().platform}>
        <div className="cv-top" />
        <div className="cv-first-stage">
          <form
            noValidate
            className="cv-panel cv-first"
            onSubmit={(event) => {
              event.preventDefault();
              submitHome();
            }}
            onKeyDown={(event) => {
              if (
                event.key === "Escape" &&
                beforeEdit &&
                !event.defaultPrevented &&
                !isComposingKey(event) &&
                !hasBlockingModal()
              ) {
                event.preventDefault();
                cancelEdit();
              }
            }}
          >
            {beforeEdit ? (
              <div className="cv-first-body">
                <button type="button" className="cv-btn" onClick={cancelEdit}>
                  <ChevronLeft size={16} /> Back
                </button>
                {folderIcon}
                <h1>Folder name and location</h1>
                <p>Keep your canvases together on this computer.</p>
                <label className="cv-form">
                  Folder name
                  <input
                    ref={nameField}
                    required
                    value={folderName}
                    aria-invalid={!!nameError}
                    onChange={(event) => {
                      nameTyped.current = true;
                      setFolderName(event.target.value);
                      setNameError(null);
                    }}
                  />
                </label>
                <button
                  type="button"
                  className="cv-row cv-location"
                  onClick={() => void chooseFolder()}
                >
                  <Folder size={17} />
                  <span>{path ?? "Choose a folder"}</span>
                  <strong>Change</strong>
                </button>
                {failure}
                <button type="submit" className="cv-primary" disabled={!canCreate}>
                  Save changes <ArrowRight size={18} />
                </button>
              </div>
            ) : (
              <>
                <div className="cv-first-scene" />
                <div className="cv-first-body">
                  <span className="cv-first-mark">
                    <DohcMark size={32} title="" />
                  </span>
                  <h1>Welcome to dohc</h1>
                  <p>Your canvases live in one folder on this computer. No account needed.</p>
                  <button
                    type="button"
                    ref={changeButton}
                    className="cv-row cv-location"
                    disabled={busy}
                    onClick={() => {
                      setBeforeEdit({ root, name: folderName, typed: nameTyped.current });
                      if (root) setError(null);
                    }}
                  >
                    {folderIcon}
                    <span title={path ?? undefined}>
                      <b className="block truncate">{folderName}</b>
                      {path ? (
                        <PathLine path={path} />
                      ) : error ? (
                        "Choose a folder"
                      ) : (
                        "Finding a folder…"
                      )}
                    </span>
                    <strong>Change</strong>
                  </button>
                  {failure}
                  <button
                    ref={createButton}
                    type="submit"
                    className="cv-primary"
                    disabled={!canCreate}
                  >
                    {creating ? "Creating…" : "Create folder and canvas"} <ArrowRight size={18} />
                  </button>
                  <div className="cv-first-actions">
                    {props.onOpenExisting && (
                      <button
                        type="button"
                        className="cv-row"
                        disabled={busy}
                        onClick={async () => {
                          setOpening(true);
                          try {
                            await props.onOpenExisting?.();
                          } finally {
                            setOpening(false);
                          }
                        }}
                      >
                        <FolderOpen size={19} /> Open an existing folder <ChevronRight size={15} />
                      </button>
                    )}
                    {props.onOpenShare && (
                      <button
                        type="button"
                        data-testid="first-run-open-share"
                        className="cv-row"
                        disabled={busy}
                        onClick={props.onOpenShare}
                      >
                        <Link size={19} /> Open a share <ChevronRight size={15} />
                      </button>
                    )}
                    {props.onJoinSynced && (
                      <button
                        type="button"
                        data-testid="first-run-join-synced"
                        className="cv-row"
                        disabled={busy}
                        onClick={props.onJoinSynced}
                      >
                        <Cloud size={19} /> Join a synced workspace <ChevronRight size={15} />
                      </button>
                    )}
                  </div>
                </div>
              </>
            )}
          </form>
        </div>
      </main>
    );
  }

  return (
    <form
      noValidate
      className="mt-1 flex w-full flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void createWorkspace();
      }}
    >
      <label htmlFor="new-workspace-name" className="mb-2 w-fit text-[12px] text-muted">
        Workspace name
      </label>
      <div className="relative isolate flex flex-col">
        <FolderSheets />
        {/* The card's top-left corner is square so the tab sits on it, and
            the tab's bottom edge matches the card fill to hide the seam. The
            tab stops at 60% of the card, so a long name scrolls inside it and
            two sheets always show. */}
        <label
          className={`relative z-3 -mb-0.5 flex h-8 w-fit min-w-36 max-w-[60%] cursor-text items-center gap-2 rounded-t-lg border border-b-panel bg-panel pl-4 pr-3.5 transition-colors ${
            nameError
              ? "border-t-danger border-x-danger"
              : "border-t-raised-line border-x-raised-line keyboard:focus-within:border-t-ink keyboard:focus-within:border-x-ink"
          }`}
        >
          <input
            ref={nameField}
            id="new-workspace-name"
            data-framed-input=""
            aria-label="Workspace name"
            value={folderName}
            onChange={(event) => {
              nameTyped.current = true;
              setFolderName(event.currentTarget.value);
              setNameError(null);
            }}
            onBlur={(event) => {
              // A long name scrolls to its caret; at rest the tab shows its start.
              event.currentTarget.scrollLeft = 0;
              checkName();
            }}
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? "new-workspace-name-error" : undefined}
            placeholder={DEFAULT_FOLDER_NAME}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            className={`field-sizing-content min-w-0 border-0 bg-transparent p-0 text-ellipsis text-sm font-medium text-ink placeholder:text-subtle ${nameError ? "shadow-[inset_0_-1px_0_var(--dohc-danger)] focus:shadow-[inset_0_-1px_0_var(--dohc-danger)]!" : ""}`}
          />
          <Pencil size={13} strokeWidth={1.9} aria-hidden className="shrink-0 text-subtle" />
        </label>
        <div className="dohc-elevated relative z-2 flex flex-col gap-4 rounded-xl rounded-tl-none border border-line bg-panel p-5">
          {nameError ? (
            <FieldError id="new-workspace-name-error" className="-mb-2">
              {nameError}
            </FieldError>
          ) : null}
          <div className="flex min-w-0 items-center gap-2 text-subtle">
            <Folder size={13} strokeWidth={1.9} aria-hidden className="shrink-0" />
            <span
              id="new-workspace-location"
              data-testid="new-workspace-location"
              className="min-w-0 flex-1 select-text text-[12px] leading-4 text-muted wrap-anywhere"
            >
              {path ?? (error ? "Choose a folder" : "…")}
            </span>
            {/* It stays live when no default arrived, so the person can still
                choose a folder by hand. */}
            <GhostButton
              aria-label="Change location"
              aria-describedby="new-workspace-location"
              onClick={() => void chooseFolder()}
              className={error ? "shrink-0 border border-line" : "-mr-2 shrink-0"}
            >
              Change
            </GhostButton>
          </div>

          {error ? (
            <p role="alert" className="-mt-2 text-xs leading-relaxed text-danger">
              {error}
            </p>
          ) : null}

          <PrimaryButton
            type="submit"
            disabled={!canCreate}
            className="inline-flex min-h-9! items-center justify-center gap-1.5"
          >
            {creating ? "Creating…" : "Create workspace"}
          </PrimaryButton>
        </div>
      </div>
    </form>
  );
}

// "Open an existing folder as a workspace": one picker, then attach. Shared
// by Manage workspaces and the workspace's Open folder so both spell the
// route the same way. A failure goes to `refused` with the folder chosen,
// or null when the picker itself failed, and the answer is null.
export async function openExistingFolder(
  refused: (error: unknown, folder: string | null) => void,
): Promise<Workspace | null> {
  let picked: string | null = null;
  try {
    picked = await bridge().pickWorkspaceRoot();
    if (!picked) return null;
    return await bridge().attachWorkspaceFolder({ rootPath: picked });
  } catch (error) {
    if (!isCloudSyncFolderCancelled(error)) refused(error, picked);
    return null;
  }
}
