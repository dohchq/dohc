import type { EndedCopyActionResult, EndedCopyPreview } from "@dohc/workspace-contracts/ended-copy";
import { FolderCheck, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import type { WorkspaceSummary } from "../ipc/bridgeContract";
import { bridge } from "./bridge";
import { ipcErrorMessage } from "./ipcError";
import { workspaceName } from "./Titlebar";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { useWorkspaceQuery } from "./workspace/useWorkspaceQuery";
import { useWorkspaceSession, WorkspaceSessionProvider } from "./workspace/workspaceSession";

export type EndedCopyAction = "trash" | "keep";

// What a person can do with a copy once its share or membership ended, in the
// row menu of Manage workspaces and in the copy's own banner.
export const ENDED_COPY_LABELS: Record<EndedCopyAction, string> = {
  trash: "Move to trash",
  keep: "Keep as my own files",
};

export function isEndedCopy(workspace: WorkspaceSummary): boolean {
  return workspace.shareView?.ended === true && !workspace.shareView.damaged;
}

const LISTED = 5;
const trashName = () => (bridge().platform === "win32" ? "Recycle Bin" : "trash");
const files = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;

function UnsentFiles({ action, preview }: { action: EndedCopyAction; preview: EndedCopyPreview }) {
  const { unsent, unsentTotal: total } = preview;
  const listed = unsent.slice(0, LISTED);
  if (total === 0)
    return preview.unsentComplete && preview.recoveryCopies === 0 ? (
      <p className="m-0">Every file here matches what the share last sent.</p>
    ) : null;
  return (
    <div>
      <p className="m-0">
        {action === "trash"
          ? `${files(total)} may exist only on this computer:`
          : `${files(total)} may differ from what the owner has:`}
      </p>
      <ul data-testid="ended-copy-unsent" className="m-0 mt-1 list-none p-0 text-ink">
        {listed.map((path) => {
          const slash = path.lastIndexOf("/");
          return (
            // The name comes first, so a long folder never hides it.
            <li key={path} title={path} className="truncate">
              {path.slice(slash + 1)}
              {slash > 0 ? <span className="text-muted"> in {path.slice(0, slash)}</span> : null}
            </li>
          );
        })}
        {total > listed.length ? (
          <li className="text-muted">and {total - listed.length} more</li>
        ) : null}
      </ul>
    </div>
  );
}

function RecoveryCopies({
  action,
  preview,
}: {
  action: EndedCopyAction;
  preview: EndedCopyPreview;
}) {
  const { recoveryCopies: total, recoveryFolders: folders } = preview;
  if (total === 0) return null;
  return (
    <p data-testid="ended-copy-recovery" className="m-0 break-words">
      {total} recovery {total === 1 ? "copy" : "copies"} inside it may hold edits the owner never
      got.{" "}
      {action === "trash"
        ? `Look in ${folders.join(" and ")} first.`
        : `Copy what you need out of ${folders.join(" and ")} first.`}
    </p>
  );
}

function Facts({ action, preview }: { action: EndedCopyAction; preview: EndedCopyPreview }) {
  const folder = preview.folder.slice(
    Math.max(preview.folder.lastIndexOf("/"), preview.folder.lastIndexOf("\\")) + 1,
  );
  const trash = trashName();
  return (
    <>
      <p className="m-0">
        {action === "trash"
          ? `The copy’s folder goes to the ${trash}, with its files, History, chats and recovery copies.`
          : `The files stay where they are, and dohc shows you the folder. It can’t connect to the share again. The copy’s History, chats and recovery copies go to the ${trash}.`}
      </p>
      <UnsentFiles action={action} preview={preview} />
      <RecoveryCopies action={action} preview={preview} />
      {preview.unsentComplete ? null : (
        <p className="m-0">
          dohc couldn’t check every file. Look through the folder before you continue.
        </p>
      )}
      {preview.typing ? (
        <p className="m-0">Typing that was never saved to a file stays in Notices.</p>
      ) : null}
      {preview.secrets ? (
        <p className="m-0">
          The secrets saved for it on this computer are deleted. That can’t be undone.
        </p>
      ) : null}
      <p className="m-0 break-words">
        {action === "trash"
          ? `To undo this, restore ${folder} from the ${trash}, then choose it in Open folder.`
          : "To use the files in dohc, choose the folder in Open folder. It becomes your own workspace."}
      </p>
    </>
  );
}

type DialogProps = {
  workspace: WorkspaceSummary;
  action: EndedCopyAction;
  onClose: () => void;
  // The copy left the list, or its files moved and only its row is left.
  onDone: () => void | Promise<void>;
};

// Manage workspaces shows no workspace of its own, so the dialog brings the
// copy's session.
export function EndedCopyDialog(props: DialogProps) {
  return (
    <WorkspaceSessionProvider workspaceId={props.workspace.workspaceId}>
      <EndedCopyConfirm {...props} />
    </WorkspaceSessionProvider>
  );
}

// Asks the server and looks through the copy first, then says what goes and
// what stays. A refusal leaves only Cancel.
function EndedCopyConfirm(props: DialogProps) {
  const { workspace, action } = props;
  const copyId = workspace.workspaceId;
  const look = useWorkspaceQuery(useWorkspaceSession(), {
    key: `ended-copy:${copyId}`,
    load: () => bridge().previewEndedCopy({ copyId }),
  });
  // What the action answered. The preview's token worked once, so trying again
  // starts from a new look.
  const [answer, setAnswer] = useState<string | null>(null);
  const preview = answer === null && look.value?.ok ? look.value : null;
  const problem =
    answer ??
    (look.value?.ok === false
      ? look.value.reason
      : look.error
        ? ipcErrorMessage(look.error, "dohc could not check this copy.")
        : null);
  const [busy, setBusy] = useState(false);
  const finished = useRef(false);

  async function confirm() {
    if (!preview || busy) return;
    setBusy(true);
    const input = { copyId, previewToken: preview.previewToken };
    let result: EndedCopyActionResult;
    try {
      result = await (action === "trash"
        ? bridge().trashEndedCopy(input)
        : bridge().keepEndedCopy(input));
    } catch (error) {
      result = {
        ok: false,
        code: "failed",
        reason: ipcErrorMessage(error, "dohc could not finish this."),
      };
    }
    setBusy(false);
    if (!result.ok) return setAnswer(result.reason);
    if (result.warning) {
      finished.current = true;
      return setAnswer(result.warning);
    }
    await props.onDone();
  }

  const name = workspaceName(workspace);
  return (
    <ConfirmDialog
      icon={action === "trash" ? Trash2 : FolderCheck}
      intent={action === "trash" ? "danger" : "default"}
      title={
        action === "trash"
          ? `Move ${name} to the ${trashName()}?`
          : `Keep the files in ${name} as your own?`
      }
      confirmLabel={
        busy ? (action === "trash" ? "Moving…" : "Finishing…") : ENDED_COPY_LABELS[action]
      }
      confirmDisabled={!preview || busy}
      cancelLabel={problem ? "Close" : undefined}
      testId="ended-copy-dialog"
      cancelTestId="ended-copy-cancel"
      confirmTestId="ended-copy-confirm"
      onCancel={() => {
        if (busy) return;
        if (finished.current) void props.onDone();
        else props.onClose();
      }}
      onConfirm={() => void confirm()}
    >
      {preview ? (
        <Facts action={action} preview={preview} />
      ) : problem ? (
        <p data-testid="ended-copy-problem" role="alert" className="m-0 text-danger">
          {problem}
        </p>
      ) : (
        <p role="status" className="m-0">
          Checking whether it ended, and which files exist only here…
        </p>
      )}
    </ConfirmDialog>
  );
}
