import { useId, useRef, useState } from "react";
import { CopyPlus, TriangleAlert } from "lucide-react";
import { isCloudSyncFolderCancelled } from "../../ipc/errorWords";
import type {
  CollectionLeft,
  CopiedCollection,
  CopyNames,
  WorkspaceCopyLeftOut,
  WorkspaceCopyResult,
} from "../../ipc/workspaceCopyOperations";
import { NOT_ON_SERVER } from "../../workspaces/syncFailureWords";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { formatDayClock } from "../time";
import { Overlay } from "../Overlay";
import {
  ConfirmActions,
  ConfirmationCard,
  ConfirmationHead,
  confirmPanel,
  FOCUS_RING,
} from "../ui/ConfirmDialog";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { PathLine } from "../ui/PathLine";
import { PendingState } from "../ui/PendingState";
import { useRequestSequence } from "../useRequestSequence";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { SettingRow } from "./SettingRow";

const counted = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;

const LEFT_OUT: [keyof WorkspaceCopyLeftOut, (count: number) => string][] = [
  ["secrets", (count) => counted(count, "protected file")],
  ["untracked", (count) => `${counted(count, "file")} you chose not to track`],
  ["ignoredFolders", (count) => counted(count, "ignored folder")],
  ["links", (count) => `${counted(count, "link")} to another place on this computer`],
  ["folderRules", (count) => counted(count, "folder access rule")],
  ["other", (count) => `${counted(count, "item")} dohc can't keep in History`],
];

const COLLECTION_LEFT: Record<CollectionLeft["reason"], string> = {
  "signed-out": "sign in to your server to copy its records",
  "no-copy": "this computer has no copy of its records",
  archived: "it is archived",
  "not-moved": "its records never finished moving to the server",
  rules: "its files don't match its saved records",
  duplicate: "more than one dataset.json names it",
  failed: "dohc couldn't copy its records",
};

/** The owner's way on when the server doesn't have this workspace. */
export function WorkspaceCopyRow(props: {
  workspaceId: string;
  home: string;
  /** The server answered that it doesn't have this workspace. */
  offered: boolean;
}) {
  // The dialog stays while it is open, even if a later sync pass works.
  const [open, setOpen] = useState(false);
  if (!props.offered && !open) return null;
  return (
    <>
      <SettingRow
        title="Copy to a new workspace"
        testId="settings-row-copy-workspace"
        description={
          <span className="flex gap-1">
            <TriangleAlert size={12} aria-hidden className="mt-0.5 shrink-0 text-danger" />
            <span>
              {NOT_ON_SERVER} Your work is still on this computer. Copy it to a new workspace, then
              turn sync on there.
            </span>
          </span>
        }
      >
        <SecondaryButton data-testid="copy-workspace-open" onClick={() => setOpen(true)}>
          Copy…
        </SecondaryButton>
      </SettingRow>
      {open ? (
        <WorkspaceCopyDialog
          workspaceId={props.workspaceId}
          home={props.home}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function WorkspaceCopyDialog(props: { workspaceId: string; home: string; onClose: () => void }) {
  const { workspaceId, onClose } = props;
  const id = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const requests = useRequestSequence([workspaceId]);
  const [chosen, setChosen] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<WorkspaceCopyResult | null>(null);
  const read = useWorkspaceQuery(useWorkspaceSession(), {
    key: `copy-workspace:${workspaceId}`,
    load: () => bridge().previewWorkspaceCopy({ workspaceId }),
  });
  const preview = read.value;
  const destination = chosen ?? preview?.destination ?? null;
  const refused = read.error
    ? ipcErrorMessage(read.error, "dohc could not read this workspace.")
    : null;

  async function chooseFolder() {
    const request = requests.next();
    try {
      const picked = await bridge().pickWorkspaceRoot();
      if (!requests.isCurrent(request) || picked === null) return;
      setChosen(picked);
      setProblem(null);
    } catch (cause) {
      if (requests.isCurrent(request))
        setProblem(ipcErrorMessage(cause, "dohc could not open the folder picker."));
    }
  }

  async function copy() {
    if (destination === null) return;
    const request = requests.next();
    setCopying(true);
    setProblem(null);
    try {
      const result = await bridge().copyWorkspace({ workspaceId, destination });
      if (requests.isCurrent(request)) setDone(result);
    } catch (cause) {
      if (!requests.isCurrent(request)) return;
      if (isCloudSyncFolderCancelled(cause)) return;
      setProblem(ipcErrorMessage(cause, "dohc could not copy this workspace."));
      // The folder may hold an unfinished copy now, so the next try gets another.
      setChosen(null);
      void read.retry();
    } finally {
      if (requests.isCurrent(request)) setCopying(false);
    }
  }

  async function openCopy(copied: WorkspaceCopyResult) {
    const request = requests.next();
    try {
      await bridge().openWorkspaceWindow({ workspaceId: copied.workspaceId });
      if (requests.isCurrent(request)) onClose();
    } catch (cause) {
      if (requests.isCurrent(request))
        setProblem(ipcErrorMessage(cause, "dohc could not open the new workspace."));
    }
  }

  const alert = problem ?? refused;
  return (
    <Overlay
      onClose={() => {
        if (!copying) onClose();
      }}
      panelRef={panelRef}
      panelProps={confirmPanel(`${id}-title`, `${id}-body`)}
    >
      <ConfirmationCard icon={CopyPlus} testId="copy-workspace-dialog">
        {done ? (
          <>
            <ConfirmationHead
              titleId={`${id}-title`}
              bodyId={`${id}-body`}
              title="Your work is in a new workspace"
            >
              <p className="m-0">
                {counted(done.files, "file")}, {counted(done.canvases, "canvas", "canvases")} and{" "}
                {counted(done.collections.length, "Collection")} came along. Open it, then turn sync
                on in its sync settings.
              </p>
              <p className="m-0">This workspace is unchanged and keeps its History and chats.</p>
            </ConfirmationHead>
            <div className="flex flex-col gap-2 text-[13px] text-muted">
              <PathLine path={done.rootPath} />
              <Collections coming={done.collections} left={done.collectionsLeft} />
              <Names label="Automations switched off" value={done.automationsOff} />
              <Unreadable value={done} />
              {done.widgetsLeft > 0 ? (
                <p className="m-0">
                  {counted(done.widgetsLeft, "widget")} left off because{" "}
                  {done.widgetsLeft === 1 ? "its" : "their"} work stayed behind.
                </p>
              ) : null}
              <LeftOut value={done.leftOut} />
            </div>
          </>
        ) : (
          <>
            <ConfirmationHead
              titleId={`${id}-title`}
              bodyId={`${id}-body`}
              title={`Copy ${props.home} to a new workspace?`}
            >
              <p className="m-0">
                dohc saves your open notes, then copies your current files, notes, canvases and
                Collections. History and chats stay in this workspace.
              </p>
              <p className="m-0">
                The new workspace is only on this computer until you turn sync on. Set up sharing,
                links, published apps, app approvals and saved secrets again there.
              </p>
            </ConfirmationHead>
            {preview ? (
              <div className="flex flex-col gap-2 text-[13px] text-muted">
                <div className="flex items-center gap-3">
                  <div className="min-w-0 flex-1" data-testid="copy-workspace-destination">
                    {destination ? <PathLine path={destination} /> : "Choose an empty folder."}
                  </div>
                  <SecondaryButton
                    data-testid="copy-workspace-choose"
                    className={FOCUS_RING}
                    disabled={copying}
                    onClick={() => void chooseFolder()}
                  >
                    Choose folder…
                  </SecondaryButton>
                </div>
                <p className="m-0">
                  {counted(preview.files, "file")},{" "}
                  {counted(preview.canvases, "canvas", "canvases")} and{" "}
                  {counted(preview.collections.length, "Collection")} come along.
                  {preview.automations > 0 ? " Automations come along switched off." : null}
                </p>
                <Collections coming={preview.collections} left={preview.collectionsLeft} />
                <Unreadable value={preview} />
                <LeftOut value={preview.leftOut} />
              </div>
            ) : refused ? null : (
              <PendingState label="Checking what can come along…" testId="copy-workspace-reading" />
            )}
          </>
        )}
        {copying ? (
          <p role="status" className="m-0 text-[13px] text-muted">
            A large workspace can take a few minutes. Keep dohc open.
          </p>
        ) : null}
        {alert ? (
          <p
            role="alert"
            data-testid="copy-workspace-problem"
            className="m-0 text-[13px] text-danger"
          >
            {alert}
          </p>
        ) : null}
        <ConfirmActions>
          {done ? (
            <>
              <SecondaryButton
                data-testid="copy-workspace-close"
                className={FOCUS_RING}
                onClick={onClose}
              >
                Close
              </SecondaryButton>
              <PrimaryButton
                data-testid="copy-workspace-open-new"
                className={FOCUS_RING}
                onClick={() => void openCopy(done)}
              >
                Open new workspace
              </PrimaryButton>
            </>
          ) : (
            <>
              <SecondaryButton
                data-testid="copy-workspace-cancel"
                className={FOCUS_RING}
                disabled={copying}
                onClick={onClose}
              >
                Cancel
              </SecondaryButton>
              {refused ? (
                <PrimaryButton
                  data-testid="copy-workspace-retry"
                  className={FOCUS_RING}
                  onClick={() => void read.retry()}
                >
                  Try again
                </PrimaryButton>
              ) : (
                <PrimaryButton
                  data-testid="copy-workspace-confirm"
                  className={FOCUS_RING}
                  disabled={copying || read.pending || destination === null}
                  onClick={() => void copy()}
                >
                  {copying ? "Copying…" : "Copy"}
                </PrimaryButton>
              )}
            </>
          )}
        </ConfirmActions>
      </ConfirmationCard>
    </Overlay>
  );
}

/** Always open: records that stay behind or are old matter before the copy. */
function Collections(props: { coming: CopiedCollection[]; left: CollectionLeft[] }) {
  const { coming, left } = props;
  if (coming.length + left.length === 0) return null;
  return (
    <div
      data-testid="copy-workspace-collections"
      className="flex max-h-40 flex-col gap-1 overflow-y-auto"
    >
      {coming.map((collection, index) => (
        <p key={index} className="m-0">
          {collection.name}: records saved {formatDayClock(collection.savedAtMs)}.
          {collection.unsent > 0
            ? ` ${counted(collection.unsent, "unsent change")} ${collection.unsent === 1 ? "stays" : "stay"} here.`
            : null}
          {collection.unsentIncomplete
            ? collection.unsent > 0
              ? " There may be more."
              : " Some offline changes may stay here."
            : null}
        </p>
      ))}
      {coming.length > 0 ? (
        <p className="m-0">Files attached to records don't come along.</p>
      ) : null}
      {left.map((collection, index) => (
        <p key={index} className="m-0 text-danger">
          {collection.name} stays here: {COLLECTION_LEFT[collection.reason]}.
        </p>
      ))}
    </div>
  );
}

function Unreadable(props: { value: Record<"canvasesLeft" | "automationsLeft", CopyNames> }) {
  return (
    <>
      <Names label="Canvases dohc couldn't read" value={props.value.canvasesLeft} />
      <Names label="Automation files dohc couldn't read" value={props.value.automationsLeft} />
    </>
  );
}

function LeftOut(props: { value: WorkspaceCopyLeftOut }) {
  const groups = LEFT_OUT.filter(([key]) => props.value[key].count > 0);
  if (groups.length === 0) return null;
  return (
    <div data-testid="copy-workspace-left-out" className="flex flex-col gap-1">
      <p className="m-0">These stay in this workspace:</p>
      {groups.map(([key, words]) => (
        <Names key={key} label={words(props.value[key].count)} value={props.value[key]} bare />
      ))}
    </div>
  );
}

function Names(props: { label: string; value: CopyNames; bare?: boolean }) {
  const { count, names } = props.value;
  if (count === 0) return null;
  return (
    <details>
      <summary className="cursor-default">
        {props.bare ? props.label : `${props.label}: ${count.toLocaleString()}`}
      </summary>
      <ul className="m-0 max-h-32 list-none overflow-y-auto p-0 pl-4 text-[12px]">
        {names.map((name) => (
          <li key={name} className="break-all">
            {name}
          </li>
        ))}
        {count > names.length ? <li>and {(count - names.length).toLocaleString()} more</li> : null}
      </ul>
    </details>
  );
}
