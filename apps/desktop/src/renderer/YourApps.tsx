import { CircleCheck, CircleDashed, TriangleAlert, X } from "lucide-react";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { bridge } from "./bridge";
import { LazyOwnerAppReviewDialog } from "./canvas/lazyModals";
import { dialogPanel, Overlay, PortalOverlays } from "./Overlay";
import type { useShellError } from "./shell/useShellError";
import { GhostButton, IconButton, RetryRow, SecondaryButton } from "./ui/controls";
import { useFocusSurface } from "./ui/focusReturn";
import { PendingState } from "./ui/PendingState";
import { useWorkspaceQuery } from "./workspace/useWorkspaceQuery";
import type { WorkspaceSession } from "./workspace/workspaceSession";

type Shell = ReturnType<typeof useShellError>;
// One notice for all offers: what happened last replaces what it says. One more for what couldn't be read or opened.
const NOTICE = "offer-app";
const FAILED = "your-apps";

/** The apps this person built on a canvas shared with them: opens one, shows its access, or offers it to the owner. */
export function YourApps(props: {
  session: WorkspaceSession;
  workspaceId: string;
  /** Who an app can be offered to, or null while this person can't offer one. */
  owner: string | null;
  disabled: boolean;
  /** An offer was sent or taken back, so the proposals shown are out of date. */
  onChanged: () => void;
  showSuccess: Shell["showSuccessNotice"];
  reportError: Shell["reportShellError"];
}) {
  const { session, workspaceId, owner, onChanged, showSuccess, reportError } = props;
  const [open, setOpen] = useState(false);
  const [access, setAccess] = useState<string | null>(null);
  const [offering, setOffering] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Kept until an offer is confirmed, so trying again can't send the same app twice.
  const operationIds = useRef(new Map<string, string>());
  const found = useWorkspaceQuery(session, {
    key: JSON.stringify(["personal-apps", open]),
    manual: !open,
    load: async () => {
      const result = await bridge().publishOwnerApp({ action: "personalFolder", workspaceId });
      if (result.kind !== "personalFolder") throw new Error("dohc could not list your apps.");
      return result.apps;
    },
  });
  const { error: listError, retry: listAgain } = found;
  useEffect(() => {
    if (listError)
      reportError("dohc could not list your apps.", listError, listAgain, undefined, FAILED);
  }, [listError, listAgain, reportError]);
  const takeBack = async (appRoot: string, proposalId: string) => {
    try {
      await bridge().withdrawShareChanges({ workspaceId, proposalId });
    } catch (error) {
      if (mounted.current)
        reportError(`dohc could not take back ${appRoot}.`, error, null, undefined, NOTICE);
    }
    if (mounted.current) onChanged();
  };
  const offer = async (appRoot: string) => {
    if (offering) return;
    setOpen(false);
    setOffering(true);
    const operationId = operationIds.current.get(appRoot) ?? crypto.randomUUID();
    operationIds.current.set(appRoot, operationId);
    try {
      const result = await bridge().publishOwnerApp({
        action: "offer",
        workspaceId,
        appRoot,
        operationId,
      });
      operationIds.current.delete(appRoot);
      if (!mounted.current || result.kind !== "offered") return;
      // A retry can find the offer already answered. Only a waiting one can be taken back.
      showSuccess(
        {
          open: `Offered ${appRoot} to ${owner} for review.`,
          accepted: `${owner} accepted ${appRoot}.`,
          declined: `${owner} declined ${appRoot}.`,
          withdrawn: `You took ${appRoot} back. Offer it again to send it.`,
        }[result.state],
        result.state === "open" ? () => void takeBack(appRoot, result.proposalId) : undefined,
        undefined,
        undefined,
        undefined,
        NOTICE,
      );
    } catch (error) {
      if (mounted.current)
        reportError(`dohc could not offer ${appRoot}.`, error, null, undefined, NOTICE);
    } finally {
      if (mounted.current) {
        setOffering(false);
        onChanged();
      }
    }
  };
  const launch = async (appRoot: string, publicationId: string) => {
    if (opening !== null) return;
    setOpening(appRoot);
    try {
      const { openLocalApp } = await import("./OwnerAppPublication");
      await openLocalApp(bridge(), workspaceId, publicationId, () => mounted.current);
    } catch (error) {
      if (mounted.current)
        reportError(`dohc could not open ${appRoot}.`, error, null, undefined, FAILED);
    } finally {
      if (mounted.current) setOpening(null);
    }
  };
  return (
    <>
      <SecondaryButton
        data-testid="shared-view-your-apps"
        aria-haspopup="dialog"
        aria-busy={offering}
        disabled={props.disabled}
        onClick={() => setOpen(true)}
      >
        {offering ? "Offering…" : "Your apps"}
      </SecondaryButton>
      {/* The banner's own text size and color stop at the button. */}
      <PortalOverlays value={true}>
        {open ? (
          <Overlay
            onClose={() => setOpen(false)}
            scrim={access === null}
            panelProps={{
              ...dialogPanel("Your apps"),
              className:
                "dohc-pop-in dohc-elevated flex max-h-[calc(100vh-128px)] w-[min(520px,calc(100vw-32px))] flex-col gap-3 overflow-y-auto rounded-xl border border-line bg-panel p-6",
            }}
          >
            <header className="flex items-center justify-between">
              <h2 className="m-0 text-base font-semibold text-ink">Your apps</h2>
              <IconButton aria-label="Close" title="Close" onClick={() => setOpen(false)}>
                <X size={14} aria-hidden />
              </IconButton>
            </header>
            {listError ? (
              <RetryRow testId="your-apps-retry" onRetry={() => void listAgain()} />
            ) : !found.value ? (
              <PendingState label="Looking for your apps…" />
            ) : found.value.length ? (
              <ul className="m-0 list-none divide-y divide-line rounded-lg border border-line bg-bg p-0">
                {found.value.map(({ appRoot }) => (
                  <AppRow
                    key={appRoot}
                    {...{ session, workspaceId, appRoot, reportError }}
                    opening={opening === appRoot}
                    onOpen={(publicationId) => void launch(appRoot, publicationId)}
                    onAccess={() => setAccess(appRoot)}
                    onOffer={owner !== null && !offering ? () => void offer(appRoot) : null}
                  />
                ))}
              </ul>
            ) : (
              <p className="m-0 text-[13px] text-muted">
                Apps you build on this canvas show here. Ask your agent to build one.
              </p>
            )}
          </Overlay>
        ) : null}
        {access !== null ? (
          <LazyOwnerAppReviewDialog
            personal
            workspaceId={workspaceId}
            appRoot={access}
            reportError={reportError}
            visible
            onClose={() => setAccess(null)}
            onReopen={() => setAccess(access)}
          />
        ) : null}
      </PortalOverlays>
    </>
  );
}

/** One of a row's buttons. The app's next step has a border. It stays one element, so focus returns to it. */
const RowAction = ({
  next,
  ...rest
}: ComponentProps<typeof SecondaryButton> & { next: boolean }) => (
  <SecondaryButton
    {...rest}
    size="row"
    className={next ? "" : "border-transparent!"}
    data-next={next || undefined}
  />
);

function AppRow(props: {
  session: WorkspaceSession;
  workspaceId: string;
  appRoot: string;
  opening: boolean;
  onOpen: (publicationId: string) => void;
  onAccess: () => void;
  onOffer: (() => void) | null;
  reportError: Shell["reportShellError"];
}) {
  const { workspaceId, appRoot, reportError } = props;
  const check = useWorkspaceQuery(props.session, {
    key: JSON.stringify(["personal-app", appRoot]),
    load: async () => {
      const result = await bridge().publishOwnerApp({ action: "checkLocal", workspaceId, appRoot });
      if (result.kind !== "localChecked") throw new Error("dohc could not check this app.");
      return result;
    },
  });
  const { value, error, retry } = check;
  useEffect(() => {
    if (error) reportError(`dohc could not check ${appRoot}.`, error, retry, undefined, FAILED);
  }, [error, retry, reportError, appRoot]);
  useEffect(
    () =>
      bridge().onLocalAppsChanged((event) => {
        if (event.workspaceId === workspaceId) void retry();
      }),
    [workspaceId, retry],
  );
  // The row's next step takes over the focus of a button that its new state removed.
  const row = useRef<HTMLLIElement>(null);
  useFocusSurface(row, () => row.current?.querySelector<HTMLElement>("[data-next]"));
  const approval = value?.approval;
  const changed = value?.review === "changed" || value?.collectionsChanged === true;
  const ready = !!approval?.active && !changed;
  const [Icon, tone, words] = ready
    ? ([CircleCheck, "text-success", "Ready to open"] as const)
    : approval
      ? ([TriangleAlert, "text-warning", "Changes wait for you"] as const)
      : value?.ended.length
        ? ([CircleDashed, "text-muted", "Stopped"] as const)
        : ([TriangleAlert, "text-warning", "Waits for you"] as const);
  return (
    <li
      ref={row}
      data-testid={`your-app-${appRoot}`}
      className="flex items-center gap-2 px-3 py-2 text-[13px]"
    >
      <div className="min-w-0 flex-1">
        <p className="m-0 truncate font-medium text-ink" title={appRoot}>
          {appRoot}
        </p>
        {value ? (
          <p className="m-0 flex items-center gap-1 text-[12px] text-muted">
            <Icon size={12} aria-hidden className={tone} />
            {words}
          </p>
        ) : error ? null : (
          <PendingState label="Checking…" />
        )}
      </div>
      {props.onOffer ? (
        <GhostButton
          title={`Sends ${appRoot}’s files, not its data, for review`}
          onClick={props.onOffer}
        >
          Offer to owner
        </GhostButton>
      ) : null}
      {error ? (
        <RetryRow testId="your-app-retry" onRetry={() => void retry()} />
      ) : value ? (
        <>
          <RowAction next={!ready} onClick={props.onAccess}>
            App access
          </RowAction>
          {approval?.active ? (
            <RowAction
              next={ready}
              title="Open in your browser"
              aria-busy={props.opening}
              onClick={() => props.onOpen(approval.publicationId)}
            >
              {props.opening ? "Opening…" : "Open"}
            </RowAction>
          ) : null}
        </>
      ) : null}
    </li>
  );
}
