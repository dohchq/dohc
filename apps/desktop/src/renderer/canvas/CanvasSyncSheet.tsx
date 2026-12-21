import { X } from "lucide-react";
import type { RelayShareReceivedRow, ShareProposalRow } from "../../ipc/bridgeContract";
import type { DesktopUserSettings } from "../../settings/userSettings";
import { dialogPanel, Overlay } from "../Overlay";
import type { RelayShareTarget } from "../RelayShareDialog";
import { PreloadableFallback } from "../preloadableLazy";
import { CloudSyncSettings, type CloudSettings } from "../settings/CloudSyncSettings";
import type { ShareRemovalNotices } from "../shell/useShareRemovalNotices";
import type { AboutNotices } from "../workbench/AccessStatus";
import type { AccessContext } from "../workbench/accessReason";
import type { OpenedShare, ShareMount, SharingFocus } from "../workbench/SharingView";
import { LazySharingView } from "./lazyModals";

export type CanvasSyncTab = "sync" | "sharing";

export function CanvasSyncSheet(props: {
  workspaceId: string;
  tab: CanvasSyncTab;
  onTabChange: (tab: CanvasSyncTab) => void;
  sharingFocus?: SharingFocus | null;
  onSharingFocused?: () => void;
  onShowSharing?: (target: SharingFocus) => void;
  onSharingOpenTaken?: () => void;
  cloud: CloudSettings;
  agents?: DesktopUserSettings["agents"];
  accessContext: AccessContext;
  aboutNotices: AboutNotices;
  conflictCount: number | null;
  onReviewConflicts: () => void;
  proposals: readonly ShareProposalRow[];
  onReviewChanges: (proposalId: string) => void;
  mounts: readonly ShareMount[];
  onMountsChanged: () => void;
  onUnmount: (path: string) => Promise<void>;
  shareRemovals: ShareRemovalNotices;
  sharesRevision: number;
  reportError: (
    fallback: string,
    error: unknown,
    retry: () => void | false,
    identity?: string,
  ) => void;
  onOpenMembership: (share: RelayShareReceivedRow) => void;
  onShare: (target: RelayShareTarget) => void;
  onOpenShare: (share: OpenedShare) => void;
  onClose?: () => void;
}) {
  const { tab, onTabChange } = props;
  const tabs = (
    <div role="tablist" aria-label="Sync and sharing" className="ml-2 flex items-center gap-1">
      {(["sync", "sharing"] as const).map((value) => (
        <button
          key={value}
          type="button"
          role="tab"
          aria-selected={tab === value}
          data-testid={`canvas-${value}-tab`}
          onClick={() => onTabChange(value)}
          className={`rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors ${
            tab === value ? "bg-selected text-ink" : "text-muted hover:bg-hover hover:text-ink"
          }`}
        >
          {value === "sync" ? "Sync" : "Sharing"}
        </button>
      ))}
    </div>
  );
  const body = (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
      {tab === "sync" ? (
        <CloudSyncSettings
          workspaceId={props.workspaceId}
          cloud={props.cloud}
          agents={props.agents}
        />
      ) : (
        <PreloadableFallback
          fallback={
            <p role="status" className="text-xs text-muted">
              Opening sharing…
            </p>
          }
        >
          <LazySharingView
            workspaceId={props.workspaceId}
            shareView={false}
            context={props.accessContext}
            notices={props.aboutNotices}
            conflictCount={props.conflictCount}
            onReviewConflicts={props.onReviewConflicts}
            proposals={props.proposals}
            onReviewChanges={props.onReviewChanges}
            mounts={props.mounts}
            onMountsChanged={props.onMountsChanged}
            onUnmount={props.onUnmount}
            shareRemovals={props.shareRemovals}
            sharesRevision={props.sharesRevision}
            reportError={props.reportError}
            focus={props.sharingFocus ?? null}
            onFocused={props.onSharingFocused ?? (() => undefined)}
            onOpenMembership={props.onOpenMembership}
            onShowSharing={props.onShowSharing ?? (() => undefined)}
            onOpenTaken={props.onSharingOpenTaken ?? (() => undefined)}
            onShare={props.onShare}
            onOpenShare={props.onOpenShare}
          />
        </PreloadableFallback>
      )}
    </div>
  );
  if (!props.onClose)
    return (
      <div data-testid="canvas-sync-sheet" className="flex min-h-0 flex-1 flex-col">
        {tabs}
        {body}
      </div>
    );
  return (
    <Overlay
      onClose={props.onClose}
      panelProps={{
        ...dialogPanel("Sync and sharing"),
        "data-testid": "canvas-sync-sheet",
        className:
          "dohc-elevated flex max-h-[calc(100vh-96px)] w-[min(680px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-line bg-bg text-ink",
      }}
    >
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-5 py-3.5">
        <div className="flex items-center gap-2">
          <h2 className="m-0 text-base font-semibold text-ink">Sync and sharing</h2>
          {tabs}
        </div>
        <button
          type="button"
          className="grid size-7 place-items-center rounded-md text-subtle transition-colors hover:bg-hover hover:text-ink"
          aria-label="Close"
          onClick={props.onClose}
        >
          <X size={16} aria-hidden />
        </button>
      </header>
      {body}
    </Overlay>
  );
}
