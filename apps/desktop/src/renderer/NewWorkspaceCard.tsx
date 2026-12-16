import { DohcMark } from "@dohc/brand";
import { workspaceNameError } from "@dohc/workspace-contracts/workspace-paths";
import { Folder, Pencil, Play } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import islandPreview from "./assets/workshop-island-preview.png";
import { bridge } from "./bridge";
import type { WorkspaceSummary as Workspace } from "../ipc/bridgeContract";
import { FolderSheets } from "./FolderSheets";
import { isCloudSyncFolderCancelled } from "../ipc/errorWords";
import { DEFAULT_WORKSPACE_FOLDER_NAME as DEFAULT_FOLDER_NAME } from "../ipc/bridgeContract";
import { ipcErrorMessage } from "./ipcError";
import { FieldError, GhostButton, PrimaryButton } from "./ui/controls";
import { SwitchControl } from "./settings/SettingRow";
import { LazySitePreviewPage } from "./shell/lazyViews";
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
  // `island`: the workspace holds Workshop Island, so it opens on the island.
  onWorkspaceReady: (workspace: Workspace, island?: true) => void;
  // Whether this computer can run the island; null until the answer arrives.
  islandOffered: boolean | null;
  // Where the switch starts when the island is offered.
  islandFirst: boolean;
  canvasHome?: boolean;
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
  const [islandChosen, setIslandChosen] = useState<boolean | null>(null);
  const island = props.islandOffered === true && (islandChosen ?? props.islandFirst);
  const nameField = useRef<HTMLInputElement>(null);
  const nameTyped = useRef(false);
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
    // A share link can open a dialog in the same render as the first home.
    if (!document.querySelector("[data-dohc-modal]")) {
      nameField.current?.focus();
      nameField.current?.select();
    }
    suggestDefaultRoot();
    // rootRequests is a stable ref holder.
  }, []);

  useLayoutEffect(() => {
    if (!nameTyped.current && document.activeElement === nameField.current)
      nameField.current?.select();
  }, [folderName]);

  async function chooseFolder() {
    const request = rootRequests.next();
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
  // the name and shows what to fix. It also waits to know whether the island
  // is offered, so an early Enter never makes a different workspace than shown.
  const canCreate = root !== null && !placing && !creating && props.islandOffered !== null;

  function checkName(): string | null {
    const found = folderNameError(folderName, window.dohcDesktop?.platform ?? "");
    setNameError(found);
    return found;
  }

  async function createWorkspace() {
    if (!root || !canCreate) return;
    if (checkName()) {
      nameField.current?.focus();
      return;
    }
    setCreating(true);
    setError(null);
    const rootPath = `${root}/${folderName.trim()}`;
    try {
      if (island) {
        void LazySitePreviewPage.preload();
        props.onWorkspaceReady(await bridge().playWorkshopIsland({ rootPath }), true);
      } else {
        props.onWorkspaceReady(await bridge().createLocalWorkspace({ rootPath, kind: "personal" }));
      }
    } catch (cause) {
      if (!isCloudSyncFolderCancelled(cause)) setError(ipcErrorMessage(cause));
      setCreating(false);
    }
  }

  const path = root ? `${displayPath(root)}${isWindows() ? "\\" : "/"}${folderName.trim()}` : null;

  if (props.canvasHome)
    return (
      <main className="cv-shell" data-platform={bridge().platform}>
        <div className="cv-top" />
        <div className="cv-empty cv-start">
          <form
            noValidate
            className="cv-panel cv-first"
            onSubmit={(event) => {
              event.preventDefault();
              void createWorkspace();
            }}
          >
            <span className="cv-brand">
              <DohcMark size={24} title="" />
              dohc
            </span>
            <h1>A home for your canvases</h1>
            <p>Keep everything in one folder on this computer. No account needed.</p>
            <label className="cv-form">
              Folder name
              <input
                ref={nameField}
                required
                value={folderName}
                disabled={creating}
                onChange={(event) => {
                  nameTyped.current = true;
                  setFolderName(event.target.value);
                  setNameError(null);
                }}
              />
            </label>
            <button
              type="button"
              className="cv-row"
              disabled={creating}
              onClick={() => void chooseFolder()}
            >
              <Folder size={15} />
              <span>{path ?? "Choose a folder"}</span>
            </button>
            {(error || nameError) && <p role="alert">{nameError || error}</p>}
            <button type="submit" className="cv-primary" disabled={!canCreate}>
              {creating ? "Creating…" : "Create home"}
            </button>
            <button
              type="button"
              className="cv-btn"
              disabled={creating}
              onClick={async () => {
                const workspace = await openExistingFolder((cause) =>
                  setError(ipcErrorMessage(cause)),
                );
                if (workspace) props.onWorkspaceReady(workspace);
              }}
            >
              Open an existing folder
            </button>
            {props.onOpenShare || props.onJoinSynced ? (
              <div className="flex flex-wrap justify-center gap-2 pt-1">
                {props.onOpenShare ? (
                  <button
                    type="button"
                    data-testid="first-run-open-share"
                    className="cv-btn"
                    disabled={creating}
                    onClick={props.onOpenShare}
                  >
                    Open a share
                  </button>
                ) : null}
                {props.onJoinSynced ? (
                  <button
                    type="button"
                    data-testid="first-run-join-synced"
                    className="cv-btn"
                    disabled={creating}
                    onClick={props.onJoinSynced}
                  >
                    Join a synced workspace
                  </button>
                ) : null}
              </div>
            ) : null}
          </form>
        </div>
      </main>
    );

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
              : "border-t-raised-line border-x-raised-line focus-within:border-t-ink focus-within:border-x-ink"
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
            <p
              id="new-workspace-error"
              role="alert"
              className="-mt-2 text-xs leading-relaxed text-danger"
            >
              {error}
            </p>
          ) : null}

          {props.islandOffered ? (
            <div data-testid="workshop-island" className="flex flex-col gap-4">
              <div aria-hidden className="-mx-5 h-px bg-line" />
              <div className="flex items-center gap-3">
                <div className="h-15 w-24 shrink-0 overflow-hidden rounded-md">
                  <img
                    src={islandPreview}
                    alt=""
                    draggable={false}
                    className={`dohc-island-drift h-full w-[115%] max-w-none object-cover transition-opacity [image-rendering:pixelated] ${island ? "" : "opacity-50"}`}
                  />
                </div>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span id="workshop-island-title" className="text-[13px] font-medium text-ink">
                    Workshop Island
                  </span>
                  <p id="workshop-island-detail" className="m-0 text-[12px] leading-5 text-muted">
                    Light a lamp, then change the game by editing a list.
                  </p>
                </div>
                <SwitchControl
                  label="Workshop Island"
                  labelledBy="workshop-island-title"
                  describedBy="workshop-island-detail"
                  checked={island}
                  disabled={creating}
                  onChange={setIslandChosen}
                />
              </div>
            </div>
          ) : null}

          <PrimaryButton
            type="submit"
            disabled={!canCreate}
            className="inline-flex min-h-9! items-center justify-center gap-1.5"
          >
            {island && !creating ? (
              <Play size={14} strokeWidth={1.9} aria-hidden className="shrink-0" />
            ) : null}
            {creating ? "Creating…" : island ? "Create and play" : "Create workspace"}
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
