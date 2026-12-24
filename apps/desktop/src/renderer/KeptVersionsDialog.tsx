import { X } from "lucide-react";
import { useState } from "react";
import type { KeptShareEdit } from "../ipc/bridgeContract";
import { bridge } from "./bridge";
import { dialogPanel, Overlay } from "./Overlay";
import { dirnameOf } from "./path";
import { CopyButton } from "./ui/CopyButton";
import { RetryRow } from "./ui/controls";
import { PendingState } from "./ui/PendingState";
import { useWorkspaceQuery } from "./workspace/useWorkspaceQuery";
import type { WorkspaceSession } from "./workspace/workspaceSession";

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export type KeptVersionsNotice = {
  message: string;
  paths?: readonly string[];
  // What the notice opens. A file History can't show opens nothing.
  opens?: { label: string; edits: readonly KeptShareEdit[] };
};

// One refresh files at most one notice for the versions it can open and one
// for the files it can't, however many files changed. The words name
// nobody and claim no order: the shared version can be the owner's, another
// person's, or an earlier change of this person's own coming back.
export function keptVersionsNotices(edits: readonly KeptShareEdit[]): KeptVersionsNotice[] {
  const text = edits.filter((edit) => !edit.binary);
  const binary = edits.filter((edit) => edit.binary);
  const notices: KeptVersionsNotice[] = [];
  if (text.length === 1)
    notices.push({
      message: `${whatHappened(text)} Your version is kept in History.`,
      opens: { label: "Open your version", edits: text },
    });
  else if (text.length > 1)
    notices.push({
      message: `${whatHappened(text)} Your versions are kept in History.`,
      paths: text.map((edit) => edit.path),
      opens: { label: "Open your versions", edits: text },
    });
  if (binary.length > 0)
    notices.push({
      message: whatHappened(binary),
      ...(binary.length > 1 ? { paths: binary.map((edit) => edit.path) } : {}),
    });
  return notices;
}

function whatHappened(edits: readonly KeptShareEdit[]): string {
  const [first] = edits;
  if (first && edits.length === 1)
    return first.removed
      ? `${nameOf(first.path)} was moved or removed in the share.`
      : `The shared version of ${nameOf(first.path)} replaced yours.`;
  return edits.some((edit) => edit.removed)
    ? `${edits.length} files you changed were replaced, moved or removed in the share.`
    : `The shared versions of ${edits.length} files replaced yours.`;
}

// Two shared folders can hold files of the same name.
function FileName(props: { path: string }) {
  const folder = dirnameOf(props.path);
  return (
    <>
      {nameOf(props.path)} {folder ? <span className="text-muted">in {folder}</span> : null}
    </>
  );
}

function KeptVersion(props: {
  session: WorkspaceSession;
  workspaceId: string;
  edit: KeptShareEdit;
}) {
  const { workspaceId, edit } = props;
  const read = useWorkspaceQuery(props.session, {
    key: JSON.stringify(["kept-version", workspaceId, edit.momentId]),
    load: () => bridge().readEngineMoment({ workspaceId, momentId: edit.momentId }),
  });
  const text =
    read.value && !("status" in read.value) ? (read.value.moment?.afterText ?? null) : null;
  return (
    <section
      aria-label={`Your version of ${edit.path}`}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-2">
        <p className="m-0 min-w-0 truncate text-[13px] text-ink" title={edit.path}>
          <FileName path={edit.path} />
        </p>
        {text !== null ? (
          <CopyButton
            size="header"
            label="Copy your version"
            testId="kept-version-copy"
            getText={() => text}
          />
        ) : null}
      </div>
      {read.error ? (
        <RetryRow testId="kept-version-retry" onRetry={() => void read.retry()}>
          dohc could not read your version.
        </RetryRow>
      ) : read.value === undefined ? (
        <PendingState layout="panel" label="Opening your version…" />
      ) : text === null ? (
        <p className="m-0 p-4 text-[13px] text-muted">History can’t show this version.</p>
      ) : (
        <pre
          data-testid="kept-version-text"
          tabIndex={0}
          className="m-0 min-h-0 flex-1 select-text overflow-auto whitespace-pre-wrap px-4 py-3 font-mono text-[12px] leading-5 text-ink wrap-anywhere"
        >
          {text}
        </pre>
      )}
    </section>
  );
}

/**
 * The person's own versions of shared files, whole, after the shared ones
 * replaced them. A shared window has no History of its own to open.
 */
export function KeptVersionsDialog(props: {
  session: WorkspaceSession;
  workspaceId: string;
  edits: readonly KeptShareEdit[];
  onClose: () => void;
}) {
  const { edits } = props;
  const [chosen, setChosen] = useState(edits[0]?.momentId);
  const edit = edits.find((candidate) => candidate.momentId === chosen) ?? edits[0];
  if (!edit) return null;
  const title = edits.length === 1 ? "Your version" : "Your versions";
  return (
    <Overlay
      onClose={props.onClose}
      panelProps={{
        ...dialogPanel(title),
        "data-testid": "kept-versions-dialog",
        className:
          "dohc-elevated flex h-[min(82vh,640px)] w-[min(760px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-line bg-bg text-ink",
      }}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-4 py-3">
        <h2 className="m-0 truncate text-base font-semibold text-ink">{title}</h2>
        <button
          type="button"
          aria-label="Close"
          onClick={props.onClose}
          className="grid size-7 shrink-0 place-items-center rounded-md text-subtle transition-colors hover:bg-hover hover:text-ink"
        >
          <X size={16} aria-hidden />
        </button>
      </header>
      <div className="flex min-h-0 flex-1">
        {edits.length > 1 ? (
          <nav
            aria-label="Files"
            className="w-52 shrink-0 overflow-y-auto border-r border-line py-1"
          >
            <ul className="m-0 list-none p-0">
              {edits.map((candidate) => (
                <li key={candidate.momentId}>
                  <button
                    type="button"
                    aria-current={candidate === edit || undefined}
                    title={candidate.path}
                    onClick={() => setChosen(candidate.momentId)}
                    className={`w-full px-3 py-1.5 text-left text-[13px] ${candidate === edit ? "bg-selected text-ink" : "text-ink hover:bg-hover"} wrap-anywhere`}
                  >
                    <FileName path={candidate.path} />
                  </button>
                </li>
              ))}
            </ul>
          </nav>
        ) : null}
        <KeptVersion
          key={edit.momentId}
          session={props.session}
          workspaceId={props.workspaceId}
          edit={edit}
        />
      </div>
    </Overlay>
  );
}
