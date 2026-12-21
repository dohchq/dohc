import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowRight, Globe, LockKeyhole } from "lucide-react";
import type { IntakeResult, WorkspaceSummary } from "../../ipc/bridgeContract";
import { appLinkUrl } from "../appReviewCollectionContext";
import { bridge } from "../bridge";
import { CloudLogin } from "../CloudLogin";
import { ipcErrorMessage } from "../ipcError";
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

// One receiver for the home. On unsynced homes it polls while form links exist; on synced homes
// it checks once and polls only if pre-sync local form links still remain to deliver or drain.
export function useIntakeDelivery({
  workspaceId,
  sync,
}: Pick<WorkspaceSummary, "workspaceId" | "sync">) {
  const enabled = sync !== "paused";
  const query = useWorkspaceQuery(useWorkspaceSession(), {
    key: `form-delivery:${sync ?? "local"}`,
    manual: !enabled,
    load: () => bridge().publishIntake({ workspaceId, action: "receive" }),
  });
  const { value, error, pending, retry } = query;
  useEffect(() => {
    if (!enabled || pending) return;
    if (!error && !value?.items.length) return;
    const timer = setTimeout(
      retry,
      error || value?.items.some((item) => item.problem) ? 30_000 : 3_000,
    );
    return () => clearTimeout(timer);
  }, [enabled, value, error, pending, retry]);
  const refreshOnSession =
    enabled && (sync !== "on" || Boolean(error) || Boolean(value?.items.length));
  useSessionRefresh(refreshOnSession ? retry : undefined);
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

const FIELD_TYPE_LABELS: Record<string, string> = {
  number: "Number",
  checkbox: "Checkbox",
  date: "Date",
  url: "URL",
  select: "Choice",
  "multi-select": "Multi-choice",
};

const needsSyncGuidance = (message: string) =>
  /only add records|can't be filled|numbers its records|custom rules|sign-in/i.test(message);

function FormRows({
  items,
  select,
}: {
  items: IntakeResult["items"];
  select: (root: string) => void;
}) {
  return items.map((item) => (
    <button className="cv-row" key={item.deploymentId} onClick={() => select(item.appRoot)}>
      <Globe size={16} />
      <span className="min-w-0 break-all">
        <span>{item.appRoot}</span>
        {item.phase === "live" && <small className="block">Anyone with the link</small>}
      </span>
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
  ));
}

export function CanvasPublish({
  workspaceId,
  appRoot,
  receive,
  onOpenSync,
  syncedHome = false,
}: {
  workspaceId: string;
  appRoot?: string;
  receive?: () => Promise<void>;
  onOpenSync?: () => void;
  syncedHome?: boolean;
}) {
  const [selected, select] = useState(appRoot);
  const [confirm, setConfirm] = useState(false);
  const [changing, setChanging] = useState(false);
  const [failure, setFailure] = useState<{ action: "publish" | "end"; message: string }>();
  const [ended, setEnded] = useState(false);
  const current = useRef<AbortController | null>(null);
  const session = useWorkspaceSession();
  const status = useWorkspaceQuery(session, {
    key: "published-apps",
    load: () => bridge().publishIntake({ workspaceId, action: "list" }),
  });
  const { account, items = [] } = status.value ?? {};
  const active = items.find((item) => item.appRoot === selected);
  const paused = syncedHome && !receive;
  if (!ended && active?.phase === "draining") setEnded(true);
  const review = useWorkspaceQuery(session, {
    key: JSON.stringify(["publish", selected, account, active?.phase, active?.digest, ended]),
    manual:
      syncedHome ||
      !selected ||
      !account ||
      ended ||
      (active && (!active.accountMatches || active.phase === "draining")),
    load: () => bridge().publishIntake({ workspaceId, action: "review", appRoot: selected! }),
  });
  const { retry } = status;
  const delivery = useWorkspaceQuery(session, {
    key: JSON.stringify(["retry-delivery", active?.deploymentId]),
    manual: true,
    load: async (signal) => {
      await receive?.();
      if (!signal.aborted) await retry();
    },
  });
  const busy = changing || delivery.pending;
  useLayoutEffect(
    () => () => {
      current.current?.abort();
    },
    [session],
  );
  useSessionRefresh(retry);
  const draft = review.value?.review;
  const details = draft ?? active;
  const hasChanges = Boolean(active?.phase === "live" && draft && draft.digest !== active.digest);
  // `again` reviews the kept draft before publishing it, and stops for review if it changed.
  async function change(end: boolean, again = false) {
    const action =
      end && active
        ? { action: "end" as const, deploymentId: active.deploymentId }
        : !end && draft
          ? { action: "publish" as const, digest: draft.digest }
          : null;
    if (!action || busy) return;
    const token = new AbortController();
    current.current = token;
    setChanging(true);
    setFailure(undefined);
    try {
      if (again) {
        const fresh = await bridge().publishIntake({
          workspaceId,
          action: "review",
          appRoot: selected!,
        });
        if (token.signal.aborted) return;
        if (fresh.review?.digest !== draft?.digest) return void review.retry();
      }
      await bridge().publishIntake({ workspaceId, ...action });
      if (!token.signal.aborted && end) setEnded(true);
    } catch (error) {
      if (!token.signal.aborted)
        setFailure({
          action: end ? "end" : "publish",
          message: ipcErrorMessage(
            error,
            end ? "Couldn’t end the link." : "Couldn’t publish the app.",
          ),
        });
    } finally {
      void receive?.();
      await retry();
      if (!token.signal.aborted) {
        setConfirm(false);
        setChanging(false);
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
        <FormRows items={items} select={select} />
      </>
    );
  const closed = ended || (syncedHome && !active);
  return (
    <div className="cv-publish">
      {!appRoot && (
        <button
          className="cv-btn justify-self-start"
          disabled={busy}
          onClick={() => {
            setConfirm(false);
            setFailure(undefined);
            setEnded(false);
            select(undefined);
            void retry();
          }}
        >
          Back to published apps
        </button>
      )}
      <h3>
        <Globe size={16} />
        {selected}
      </h3>
      {closed && (
        <p role="status">
          Link ended. Your form and records stay here.{" "}
          {active &&
            !paused &&
            "Keep this workspace open and stay signed in to receive any remaining submissions."}
        </p>
      )}
      {active && paused ? (
        <p role="status">Resume sync to receive submissions.</p>
      ) : (
        account &&
        active?.accountMatches &&
        active.problem && (
          <section>
            <p role="status">
              Delivery paused.{" "}
              {active.problem === "fetch failed"
                ? "Check your connection and try again."
                : ipcErrorMessage(new Error(active.problem), "Check your connection.")}
            </p>
            {receive && (
              <button className="cv-btn mt-2" disabled={busy} onClick={delivery.retry}>
                {delivery.pending ? "Retrying delivery…" : "Retry delivery"}
              </button>
            )}
          </section>
        )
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
                <b>Published.</b>{" "}
                {syncedHome
                  ? "This form was published before sync. Publishing it again from its widget won’t update this link."
                  : hasChanges
                    ? "Your draft differs from the last confirmed version. Update it to share changes on the same link."
                    : draft && !review.error && "Your draft matches the last confirmed version."}
              </p>
            ) : (
              active && (
                <p>
                  Publishing was interrupted.{" "}
                  {syncedHome
                    ? "End this link and publish from the synced home."
                    : "Review the same draft to finish or end this link."}
                </p>
              )
            )}
            {details && (
              <>
                <section>
                  <strong>{hasChanges && "Draft access · "}Anyone with the link</strong>
                  <p>
                    Can add records to <b>{details.listName}</b> using <code>{details.action}</code>
                    .
                  </p>
                  <ul>
                    {details.fields.map((field) => (
                      <li key={field.fieldId}>
                        {field.name}
                        {field.type && FIELD_TYPE_LABELS[field.type] && (
                          <small>{FIELD_TYPE_LABELS[field.type]}</small>
                        )}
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
                  {!syncedHome && "Your files stay on this computer. "}This link shares no canvas,
                  Room, private files or existing records.
                </p>
              </>
            )}
            {review.pending && <p role="status">Checking the draft…</p>}
            {review.error && <p role="alert">{reason(review.error)}</p>}
            {failure && <p role="alert">{failure.message}</p>}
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
                    {changing ? "Ending…" : "Confirm end"}
                  </button>
                </>
              ) : (
                <>
                  {active && (
                    <button className="cv-btn" disabled={busy} onClick={() => setConfirm(true)}>
                      End link
                    </button>
                  )}
                  {active?.phase === "live" && (
                    <CopyButton
                      label="Copy app link"
                      getText={copy}
                      primary={!hasChanges}
                      sensitive={{
                        what: "the app link",
                        again: "Open Published apps to copy it again.",
                      }}
                    />
                  )}
                  {hasChanges && !review.error && !failure && draft && (
                    <button
                      className="cv-primary"
                      disabled={busy || review.pending}
                      onClick={() => void change(false)}
                    >
                      {changing ? "Updating…" : "Update published app"}
                      <ArrowRight size={15} />
                    </button>
                  )}
                  {!syncedHome && (review.error || failure) && (
                    <>
                      {onOpenSync && review.error && needsSyncGuidance(reason(review.error)) && (
                        <button className="cv-btn" onClick={onOpenSync}>
                          Sync settings
                        </button>
                      )}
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
                      {failure?.action === "publish" &&
                        !review.error &&
                        active?.phase === "starting" &&
                        draft && (
                          <button
                            className="cv-primary"
                            disabled={busy || review.pending}
                            onClick={() => void change(false, true)}
                          >
                            {changing ? "Publishing…" : "Try again"}
                            <ArrowRight size={15} />
                          </button>
                        )}
                    </>
                  )}
                  {active?.phase !== "live" && !review.error && !failure && draft && (
                    <button
                      className="cv-primary"
                      disabled={busy || review.pending}
                      onClick={() => void change(false)}
                    >
                      {changing ? "Publishing…" : "Publish app"}
                      <ArrowRight size={15} />
                    </button>
                  )}
                </>
              )}
            </footer>
          </>
        )
      )}
    </div>
  );
}

type ListedPublication = Extract<
  Awaited<ReturnType<ReturnType<typeof bridge>["publishOwnerApp"]>>,
  { kind: "listed" }
>["publications"][number];

type SyncedPublishedEntry = {
  appRoot: string;
  liveCount: number;
  audiences: string[];
  attention: string | null;
};

type SyncedPublishedSummary = {
  items: SyncedPublishedEntry[];
  unavailableCount: number;
};

function groupSyncedPublications(rows: readonly ListedPublication[]): SyncedPublishedSummary {
  const byApp = new Map<string, SyncedPublishedEntry>();
  let unavailableCount = 0;
  for (const row of rows) {
    if (row.manifestUnavailable) {
      if (row.active && row.linkCurrent && !row.operatorTakedown) unavailableCount += 1;
      continue;
    }
    const appRoot = row.movedToRoot ?? row.appRoot;
    if (row.movedToRoot && row.successorPublicationId) continue;
    const live = row.active && row.linkCurrent && !row.operatorTakedown;
    const attention = row.operatorTakedown
      ? "Disabled"
      : row.active && !row.linkCurrent
        ? "Link changed"
        : row.movedToRoot && row.linkCurrent
          ? "Paused"
          : null;
    if (!live && !attention) continue;
    const entry: SyncedPublishedEntry = byApp.get(appRoot) ?? {
      appRoot,
      liveCount: 0,
      audiences: [],
      attention: null,
    };
    if (live) {
      entry.liveCount += 1;
      const audience = row.audience === "workspace" ? "Workspace members" : "Anyone with the link";
      if (!entry.audiences.includes(audience)) entry.audiences.push(audience);
    }
    if (!entry.attention && attention) entry.attention = attention;
    byApp.set(appRoot, entry);
  }
  return {
    items: [...byApp.values()].sort((a, b) => a.appRoot.localeCompare(b.appRoot)),
    unavailableCount,
  };
}

function syncedPublicationStatus(item: SyncedPublishedEntry): string {
  const liveLabel =
    item.liveCount === 0
      ? null
      : item.liveCount === 1
        ? "Published"
        : `Published (${item.liveCount})`;
  if (liveLabel && item.attention) return `${liveLabel} · ${item.attention}`;
  return liveLabel ?? item.attention ?? "Published";
}

export function CanvasSyncedPublishedApps({
  workspaceId,
  onSelect,
  onOpenSync,
  receive,
}: {
  workspaceId: string;
  onSelect: (appRoot: string) => void;
  onOpenSync?: () => void;
  receive?: () => Promise<void>;
}) {
  const [preSyncRoot, setPreSyncRoot] = useState<string>();
  const session = useWorkspaceSession();
  const preSync = useWorkspaceQuery(session, {
    key: "synced-presync-intakes",
    load: async () => {
      if (!bridge().publishIntake) return { account: null, items: [] };
      return bridge().publishIntake({ workspaceId, action: "list" });
    },
  });
  const listed = useWorkspaceQuery(session, {
    key: "synced-published-apps",
    load: async (signal) => {
      const rows: ListedPublication[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        if (signal.aborted) return { unavailable: false as const, items: [], unavailableCount: 0 };
        const page = await bridge().publishOwnerApp({
          action: "list",
          workspaceId,
          ...(cursor ? { cursor } : {}),
        });
        if (signal.aborted) return { unavailable: false as const, items: [], unavailableCount: 0 };
        if (page.kind === "listUnavailable")
          return { unavailable: true as const, items: [], unavailableCount: 0 };
        if (page.kind !== "listed") throw new Error("Couldn’t load published apps.");
        for (const row of page.publications) {
          if (!rows.some((existing) => existing.publicationId === row.publicationId))
            rows.push(row);
        }
        cursor = page.nextCursor ?? undefined;
        if (cursor && seen.has(cursor)) throw new Error("The publication list changed. Try again.");
        if (cursor) seen.add(cursor);
      } while (cursor);
      return { unavailable: false as const, ...groupSyncedPublications(rows) };
    },
  });
  const refreshBoth = useCallback(async () => {
    await Promise.all([listed.retry(), preSync.retry()]);
  }, [listed.retry, preSync.retry]);
  useSessionRefresh(refreshBoth);
  if (preSyncRoot) {
    return (
      <>
        <button
          className="cv-btn"
          onClick={() => {
            setPreSyncRoot(undefined);
            void preSync.retry();
          }}
        >
          Back to published apps
        </button>
        <CanvasPublish
          workspaceId={workspaceId}
          appRoot={preSyncRoot}
          syncedHome
          receive={receive && (() => receive().then(preSync.retry))}
        />
      </>
    );
  }
  const preSyncItems = preSync.value?.items ?? [];
  const synced = listed.error ? undefined : listed.value;
  if (
    synced &&
    !synced.unavailable &&
    !synced.items.length &&
    !synced.unavailableCount &&
    preSync.value &&
    !preSync.error &&
    !preSyncItems.length &&
    !preSync.pending &&
    !listed.pending
  )
    return (
      <p>
        Publish an app from its widget’s … menu. You can copy links or unpublish here even after you
        remove the widget.
      </p>
    );
  return (
    <>
      {listed.error ? (
        <div className="cv-publish">
          <p role="alert">Couldn’t load synced apps. {ipcErrorMessage(listed.error)}</p>
          <footer>
            {onOpenSync && (
              <button className="cv-btn" onClick={onOpenSync}>
                Sync settings
              </button>
            )}
            <button className="cv-btn" onClick={listed.retry}>
              Retry synced apps
            </button>
          </footer>
        </div>
      ) : synced?.unavailable ? (
        <p>This server does not have app publishing enabled for this workspace.</p>
      ) : (
        synced?.items.map((item) => (
          <button className="cv-row" key={item.appRoot} onClick={() => onSelect(item.appRoot)}>
            <Globe size={16} />
            <span className="min-w-0 break-all">
              {item.appRoot}
              <small className="block">{item.audiences.join(" · ")}</small>
            </span>
            <small>{syncedPublicationStatus(item)}</small>
          </button>
        ))
      )}
      {synced && synced.unavailableCount > 0 && (
        <p className="cv-note">
          {synced.unavailableCount === 1
            ? synced.items.length > 0
              ? "1 other publication’s source is unavailable on the server."
              : "1 publication’s source is unavailable on the server."
            : synced.items.length > 0
              ? `${synced.unavailableCount} other publications’ sources are unavailable on the server.`
              : `${synced.unavailableCount} publications’ sources are unavailable on the server.`}
        </p>
      )}
      {(listed.pending || preSync.pending) && <p role="status">Checking published apps…</p>}
      {preSync.error ? (
        <div className="cv-publish">
          <p role="alert">
            Couldn’t load forms published before sync. {ipcErrorMessage(preSync.error)}
          </p>
          <button className="cv-btn" onClick={preSync.retry}>
            Try again
          </button>
        </div>
      ) : (
        preSyncItems.length > 0 && (
          <>
            <p className="cv-note">Published before sync</p>
            <FormRows items={preSyncItems} select={setPreSyncRoot} />
          </>
        )
      )}
    </>
  );
}
