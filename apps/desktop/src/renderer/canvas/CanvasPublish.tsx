import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Globe } from "lucide-react";
import type { IntakeResult } from "../../ipc/bridgeContract";
import { APP_LINK_SECRET, appLinkUrl } from "../appReviewCollectionContext";
import { bridge } from "../bridge";
import { CloudLogin } from "../CloudLogin";
import { FIELD_TYPE_LABELS } from "../collections/FieldForm";
import { ipcErrorMessage } from "../ipcError";
import { EscapeStep } from "../Overlay";
import { CopyButton } from "../ui/CopyButton";
import { serverName } from "../workbench/accessReason";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { useSessionRefresh } from "./intakeDeliveryMonitor";
import "./publish.css";

const reason = (error: unknown) => ipcErrorMessage(error, "Couldn’t check the form. Try again.");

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
        {!items.length && <p>Publish a form from its widget’s … menu.</p>}
        <FormRows items={items} select={select} />
      </>
    );
  const closed = ended || (syncedHome && !active);
  const canUpdate = hasChanges && !review.error && !failure;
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
      <h3 title={selected}>{selected}</h3>
      {closed && (
        <p role="status">
          Link ended.
          {active &&
            !paused &&
            " Keep this home open and stay signed in to get the last submissions."}
        </p>
      )}
      {active && paused ? (
        <p role="status">Resume sync to receive submissions.</p>
      ) : (
        account &&
        active?.accountMatches &&
        active.problem && (
          <div className="cv-publish-problem">
            <p role="status">
              Delivery paused.{" "}
              {active.problem === "fetch failed"
                ? "Check your connection."
                : ipcErrorMessage(new Error(active.problem), "Check your connection.")}
            </p>
            {receive && (
              <button className="cv-btn" disabled={busy} onClick={delivery.retry}>
                {delivery.pending ? "Retrying…" : "Retry delivery"}
              </button>
            )}
          </div>
        )
      )}
      {!account || (active && !active.accountMatches) ? (
        <>
          {account && active ? (
            <p>
              This account can’t manage the link on {serverName(active.serverUrl)}. Disconnect to
              switch accounts. That pauses sync for every workspace on this computer.
            </p>
          ) : active ? (
            <p>
              Sign in to the publishing account on {serverName(active.serverUrl)} to receive
              submissions.
            </p>
          ) : (
            <p>Sign in to publish.</p>
          )}
          <CloudLogin
            embedded
            untitled
            handOffSession={!account}
            onConnected={() => void retry()}
          />
        </>
      ) : (
        !closed && (
          <>
            {details && !confirm && (
              <p role="status">
                {active?.phase === "live" && <b>Published. </b>}
                Anyone with the link can add to <b>{details.listName}</b>. They can’t see it.
              </p>
            )}
            {active && !confirm && (active.phase !== "live" || syncedHome || canUpdate) && (
              <p>
                {active.phase !== "live"
                  ? syncedHome
                    ? "Publishing was interrupted. End this link, then publish from the widget."
                    : "Publishing was interrupted. Publish again or end the link."
                  : syncedHome
                    ? "Published before sync. Publishing again won’t update this link."
                    : "Update to publish your latest changes."}
              </p>
            )}
            {draft && !confirm && (active?.phase !== "live" || hasChanges) && (
              <p>
                {serverName(active?.serverUrl ?? account.serverUrl)} keeps submissions after the
                link ends. The app can contact other websites.
              </p>
            )}
            {details && !confirm && (
              <details>
                <summary>{hasChanges ? "Update details" : "Details"}</summary>
                <dl>
                  <dt>Fields</dt>
                  <dd>
                    {details.fields.map((field) => (
                      <span key={field.fieldId}>
                        {field.name}
                        <small>
                          {[
                            field.type && field.type !== "text" && FIELD_TYPE_LABELS[field.type],
                            field.required && "Required",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </small>
                      </span>
                    ))}
                  </dd>
                  <dt>Files</dt>
                  <dd>
                    {details.files.map((file) => (
                      <span key={file}>{file}</span>
                    ))}
                  </dd>
                  <dt>Server</dt>
                  <dd>{serverName(active?.serverUrl ?? account.serverUrl)}</dd>
                  <dt>Account</dt>
                  <dd>{account.email}</dd>
                </dl>
                <p>
                  The server gets this app, the list’s name and its field rules. Nothing else in
                  this home is shared.
                </p>
              </details>
            )}
            {review.pending && <p role="status">Checking the app…</p>}
            {review.error && <p role="alert">{reason(review.error)}</p>}
            {failure && <p role="alert">{failure.message}</p>}
            {confirm && (
              <>
                <EscapeStep leave={busy ? null : () => setConfirm(false)} />
                <p>
                  Visits and submissions stop, even from open forms. You can’t reopen this link. The
                  server keeps past submissions, and copies sent elsewhere stay.
                </p>
              </>
            )}
            <footer>
              {confirm ? (
                <>
                  <button className="cv-btn" disabled={busy} onClick={() => setConfirm(false)}>
                    Cancel
                  </button>
                  <button className="cv-primary" disabled={busy} onClick={() => void change(true)}>
                    {changing ? "Ending…" : "End link"}
                  </button>
                </>
              ) : (
                <>
                  {active && (
                    <button
                      className="cv-btn cv-publish-end"
                      disabled={busy}
                      onClick={() => setConfirm(true)}
                    >
                      End link
                    </button>
                  )}
                  {active?.phase === "live" && (
                    <CopyButton
                      label="Copy link"
                      getText={copy}
                      primary={!hasChanges}
                      sensitive={APP_LINK_SECRET}
                    />
                  )}
                  {canUpdate && draft && (
                    <button
                      className="cv-primary"
                      disabled={busy || review.pending}
                      onClick={() => void change(false)}
                    >
                      {changing ? "Updating…" : "Update"}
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
                        Check again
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
                      {changing ? "Publishing…" : "Publish"}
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
      attention: null,
    };
    if (live) entry.liveCount += 1;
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
    load: () => bridge().publishIntake({ workspaceId, action: "list" }),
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
    return <p>Publish an app from its widget’s … menu.</p>;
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
              {item.liveCount > 0 && <small className="block">Anyone with the link</small>}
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
