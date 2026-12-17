import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowRight, Globe, LockKeyhole } from "lucide-react";
import type { WorkspaceSummary } from "../../ipc/bridgeContract";
import { appLinkUrl } from "../appReviewCollectionContext";
import { bridge } from "../bridge";
import { CloudLogin } from "../CloudLogin";
import { CopyButton } from "../ui/CopyButton";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import "./publish.css";

function useSessionRefresh(retry?: () => Promise<void>) {
  useEffect(() => {
    if (!retry) return;
    return bridge().onCloudSessionChanged(({ phase }) => {
      if (phase === "ready") void retry();
    });
  }, [retry]);
}

// One receiver for the home. A committed row refreshes every placement through the existing list subscription.
export function useIntakeDelivery({
  workspaceId,
  sync,
}: Pick<WorkspaceSummary, "workspaceId" | "sync">) {
  const enabled = !sync;
  const query = useWorkspaceQuery(useWorkspaceSession(), {
    key: `form-delivery:${enabled}`,
    manual: !enabled,
    load: () => bridge().publishIntake({ workspaceId, action: "receive" }),
  });
  const { value, error, pending, retry } = query;
  useEffect(() => {
    if (!enabled || pending || (!error && !value?.items.length)) return;
    const timer = setTimeout(
      retry,
      error || value?.items.some((item) => item.problem) ? 30_000 : 3_000,
    );
    return () => clearTimeout(timer);
  }, [enabled, value, error, pending, retry]);
  useSessionRefresh(enabled ? retry : undefined);
  return enabled ? query : null;
}

// Polls in a leaf so a 3-second tick re-renders only this, not the canvas desk.
export function IntakeDeliveryMonitor({
  workspace,
  retryRef,
  onProblem,
}: {
  workspace: Pick<WorkspaceSummary, "workspaceId" | "sync">;
  retryRef: { current: (() => Promise<void>) | null };
  onProblem: (problem: boolean) => void;
}) {
  const query = useIntakeDelivery(workspace);
  const problem = Boolean(query?.value?.items.some((item) => item.problem));
  const retry = query?.retry ?? null;
  useLayoutEffect(() => {
    retryRef.current = retry;
    return () => {
      retryRef.current = null;
    };
  }, [retryRef, retry]);
  useEffect(() => onProblem(problem), [onProblem, problem]);
  return null;
}

const reason = (error: unknown) =>
  error instanceof Error ? error.message : "Couldn’t check the form. Try again.";

export function CanvasPublish({
  workspaceId,
  appRoot,
  receive,
}: {
  workspaceId: string;
  appRoot?: string;
  receive: () => Promise<void>;
}) {
  const [selected, select] = useState(appRoot);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [ended, setEnded] = useState(false);
  const current = useRef<AbortController | null>(null);
  const session = useWorkspaceSession();
  const status = useWorkspaceQuery(session, {
    key: "published-apps",
    load: () => bridge().publishIntake({ workspaceId, action: "list" }),
  });
  const { account, items = [] } = status.value ?? {};
  const active = items.find((item) => item.appRoot === selected);
  const review = useWorkspaceQuery(session, {
    key: JSON.stringify(["publish", selected, account, active?.phase, ended]),
    manual:
      !selected ||
      !account ||
      ended ||
      (active && (!active.accountMatches || active.phase !== "starting")),
    load: () => bridge().publishIntake({ workspaceId, action: "review", appRoot: selected! }),
  });
  const { retry } = status;
  useLayoutEffect(
    () => () => {
      current.current?.abort();
    },
    [session],
  );
  useSessionRefresh(retry);
  const draft = review.value?.review;
  const details = active ?? draft;
  async function change(end: boolean) {
    const action =
      end && active
        ? { action: "end" as const, deploymentId: active.deploymentId }
        : !end && draft
          ? { action: "publish" as const, digest: draft.digest }
          : null;
    if (!action || busy) return;
    const token = new AbortController();
    current.current = token;
    setBusy(true);
    setFailure(undefined);
    try {
      await bridge().publishIntake({ workspaceId, ...action });
      if (!token.signal.aborted && end) setEnded(true);
    } catch (error) {
      if (!token.signal.aborted) setFailure(reason(error));
    } finally {
      void receive();
      await retry();
      if (!token.signal.aborted) {
        setConfirm(false);
        setBusy(false);
      }
    }
  }
  const copy = async () => {
    if (!active) return null;
    const { link } = await bridge().publishIntake({
      workspaceId,
      action: "link",
      deploymentId: active.deploymentId,
    });
    return link ? appLinkUrl(link.url, link.publicationId) : null;
  };
  if (status.error)
    return (
      <>
        <p role="alert">{reason(status.error)}</p>
        <button className="cv-btn" onClick={retry}>
          Try again
        </button>
      </>
    );
  if (!status.value) return <p role="status">Checking published apps…</p>;
  if (!selected)
    return (
      <>
        {!items.length && (
          <p>
            Publish a form from its widget’s … menu. You can end its link here even after you remove
            the widget.
          </p>
        )}
        {items.map((item) => (
          <button className="cv-row" key={item.deploymentId} onClick={() => select(item.appRoot)}>
            <Globe size={16} />
            {item.appRoot}
            <small>
              {item.problem
                ? "Check delivery"
                : item.phase === "live"
                  ? "Published"
                  : item.phase === "draining"
                    ? "Link ended"
                    : "Check setup"}
            </small>
          </button>
        ))}
      </>
    );
  const closed = ended || active?.phase === "draining";
  return (
    <div className="cv-publish">
      <h3>
        <Globe size={16} />
        {selected}
      </h3>
      {closed && (
        <p role="status">
          Link ended. Your form and records stay here. Keep this workspace open and stay signed in
          to receive any remaining submissions.
        </p>
      )}
      {!account || (active && !active.accountMatches) ? (
        <>
          {account && active ? (
            <p>
              This app was published on {active.serverUrl}. The current account can’t manage its
              link. Disconnect to switch accounts. This pauses sync for every workspace on this
              computer.
            </p>
          ) : active ? (
            <p>Sign in to the publishing account on {active.serverUrl} to receive submissions.</p>
          ) : (
            <p>
              Sign in to dohc Drive or your own server to publish this form. Signing in keeps your
              files on this computer.
            </p>
          )}
          <CloudLogin
            embedded
            showDrive
            untitled
            handOffSession={!account}
            onConnected={() => void retry()}
          />
        </>
      ) : (
        !closed && (
          <>
            <p>
              {account.email} · {active?.serverUrl ?? account.serverUrl}
            </p>
            {active?.phase === "live" ? (
              <p role="status">
                <b>Published.</b> The link opens this snapshot. To share your edits, end this link
                and publish again.
              </p>
            ) : (
              active && (
                <p>Publishing was interrupted. Review the same draft to finish or end this link.</p>
              )
            )}
            {details && (
              <>
                <section>
                  <strong>Anyone with the link</strong>
                  <p>
                    Can add records to <b>{details.listName}</b> using <code>{details.action}</code>
                    .
                  </p>
                  <ul>
                    {details.fields.map((field) => (
                      <li key={field.fieldId}>
                        {field.name}
                        {field.required && <small>Required</small>}
                      </li>
                    ))}
                  </ul>
                  <p>Visitors can’t read, edit or delete records.</p>
                </section>
                <p>
                  The server receives the compiled app, its file names, the list name and the rules
                  for these fields. It keeps submission history, even after you end the link. The
                  app can contact other websites.
                </p>
                <details>
                  <summary>App files ({details.files.length})</summary>
                  {details.files.map((file) => (
                    <code key={file}>{file}</code>
                  ))}
                </details>
                <p className="cv-publish-private">
                  <LockKeyhole size={15} />
                  Your files stay on this computer. This link shares no canvas, Room, private files
                  or existing records.
                </p>
              </>
            )}
            {review.pending && <p role="status">Checking the draft…</p>}
            {review.error && <p role="alert">{reason(review.error)}</p>}
            {failure && <p role="alert">{failure}</p>}
            {confirm && (
              <p>
                Ending this link stops new visits and submissions, including from open forms. It
                can’t recall copies or stop other websites. A new link requires publishing again.
              </p>
            )}
            <footer>
              {confirm ? (
                <>
                  <button className="cv-btn" disabled={busy} onClick={() => setConfirm(false)}>
                    Cancel
                  </button>
                  <button className="cv-primary" disabled={busy} onClick={() => void change(true)}>
                    {busy ? "Ending…" : "Confirm end"}
                  </button>
                </>
              ) : (
                <>
                  {active && (
                    <button className="cv-btn" disabled={busy} onClick={() => setConfirm(true)}>
                      End link
                    </button>
                  )}
                  {active?.phase === "live" ? (
                    <CopyButton
                      label="Copy app link"
                      getText={copy}
                      primary
                      sensitive={{
                        what: "the app link",
                        again: "Open Published apps to copy it again.",
                      }}
                    />
                  ) : review.error || failure ? (
                    <button
                      className="cv-btn"
                      disabled={busy || review.pending}
                      onClick={() => {
                        setFailure(undefined);
                        void review.retry();
                      }}
                    >
                      Review again
                    </button>
                  ) : (
                    draft && (
                      <button
                        className="cv-primary"
                        disabled={busy || review.pending}
                        onClick={() => void change(false)}
                      >
                        {busy ? "Publishing…" : "Publish app"}
                        <ArrowRight size={15} />
                      </button>
                    )
                  )}
                </>
              )}
            </footer>
          </>
        )
      )}
      {active?.accountMatches && active.problem && (
        <p role="status">Delivery paused. {active.problem}</p>
      )}
    </div>
  );
}
