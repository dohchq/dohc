import { Play } from "lucide-react";
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { bridge } from "./bridge";
import { ipcErrorMessage } from "./ipcError";
import { ShellErrorReporter, ShellNoticeClear } from "./shell/useShellError";
import { EmptyState, RetryRow, SecondaryButton } from "./ui/controls";
import { PendingState } from "./ui/PendingState";

export type SandboxedVisualFrameProps = {
  html: string;
  workspaceId: string;
  // The frame's accessible name.
  title: string;
  // "full" fills its parent. "inline" is 400px tall, with Expand.
  mode: "full" | "inline";
  // false waits for Run preview before any script runs.
  autoRun: boolean;
  headerLabel?: string;
  actions?: ReactNode;
  onOpenExternally?: () => void;
  onClose?: () => void;
};

// An attribute or stylesheet that loads from another site, which the frame's
// policy blocks.
const WEB_ASSET =
  /(?:\b(?:src|href|srcset|poster)\s*=\s*["']?|url\(\s*["']?|@import\s+["'])\s*(?:https?:)?\/\//i;
export const loadsFromWeb = (html: string) => WEB_ASSET.test(html);

const closeToken = (workspaceId: string, token: string) =>
  void Promise.resolve()
    .then(() => bridge().visualPreview({ action: "close", workspaceId, token }))
    .catch(() => undefined);

// The HTML runs in an opaque origin with scripts only: no dohc bridge, no
// files, no storage, and no network. Each snapshot gets its own frame.
export function SandboxedVisualFrame(props: SandboxedVisualFrameProps) {
  const { html, workspaceId, mode } = props;
  const [running, setRunning] = useState(props.autoRun);
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [shown, setShown] = useState<{ workspaceId: string; url: string } | null>(null);
  const [failure, setFailure] = useState<{ html: string; message: string } | null>(null);
  const noticeId = `visual-preview:${workspaceId}:${useId()}`;
  const reportRef = useRef(useContext(ShellErrorReporter));
  reportRef.current = useContext(ShellErrorReporter);
  const clearRef = useRef(useContext(ShellNoticeClear));
  clearRef.current = useContext(ShellNoticeClear);

  useEffect(() => {
    if (!running) return;
    let live = true;
    let token: string | undefined;
    void Promise.resolve()
      .then(() =>
        bridge().visualPreview({
          action: "open",
          workspaceId,
          kind: mode === "full" ? "file" : "inline",
          html,
        }),
      )
      .then(
        (result) => {
          if (result.kind !== "opened") return;
          token = result.token;
          if (!live) return closeToken(workspaceId, token);
          setShown({ workspaceId, url: result.url });
          setFailure(null);
          clearRef.current?.(noticeId);
        },
        (error: unknown) => {
          if (!live) return;
          const message = ipcErrorMessage(error);
          setFailure({ html, message });
          reportRef.current?.({
            identity: noticeId,
            message,
            cause: error,
            retry: () => setAttempt((count) => count + 1),
          });
        },
      );
    return () => {
      live = false;
      if (token) closeToken(workspaceId, token);
    };
  }, [running, html, workspaceId, mode, attempt, noticeId]);

  const url = shown?.workspaceId === workspaceId ? shown.url : null;
  const inline = mode === "inline";
  const offline = loadsFromWeb(html);
  let body;
  if (!running) {
    body = (
      <EmptyState data-testid="visual-frame-run" icon={Play} title="This preview runs scripts.">
        <SecondaryButton onClick={() => setRunning(true)}>Run preview</SecondaryButton>
      </EmptyState>
    );
  } else if (failure?.html === html) {
    body = (
      <RetryRow testId="visual-frame-failed" onRetry={() => setAttempt((count) => count + 1)}>
        {failure.message}
      </RetryRow>
    );
  } else if (url) {
    body = (
      <iframe
        key={url}
        data-testid="visual-frame"
        title={props.title}
        src={url}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        className="min-h-0 w-full flex-1 border-0"
      />
    );
  } else {
    body = <PendingState layout="panel" label="Loading preview…" />;
  }

  return (
    <div
      data-testid="visual-preview"
      className={`flex min-h-0 flex-col ${inline ? (expanded ? "h-[80vh]" : "h-100") : "flex-1"}`}
    >
      {offline || inline ? (
        <div className="flex items-center gap-2 border-b border-line bg-panel-2 px-4 py-1 text-[12px] text-muted">
          <span className="min-w-0 flex-1">
            {offline
              ? "This preview is offline. Anything it loads from the web is blocked."
              : (props.headerLabel ?? null)}
          </span>
          {props.actions}
          {offline && props.onOpenExternally ? (
            <SecondaryButton size="row" onClick={props.onOpenExternally}>
              Open externally
            </SecondaryButton>
          ) : null}
          {inline ? (
            <SecondaryButton size="row" onClick={() => setExpanded((open) => !open)}>
              {expanded ? "Collapse" : "Expand"}
            </SecondaryButton>
          ) : null}
          {inline && props.onClose ? (
            <SecondaryButton size="row" onClick={props.onClose}>
              Close
            </SecondaryButton>
          ) : null}
        </div>
      ) : null}
      {body}
    </div>
  );
}
