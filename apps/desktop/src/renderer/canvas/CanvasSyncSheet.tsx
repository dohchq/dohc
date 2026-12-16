import { X } from "lucide-react";
import type { RelayShareReceivedRow, ShareProposalRow } from "../../ipc/bridgeContract";
import type { DesktopUserSettings } from "../../settings/userSettings";
import { dialogPanel, Overlay } from "../Overlay";
import type { RelayShareTarget } from "../RelayShareDialog";
import { CloudSyncSettings, type CloudSettings } from "../settings/CloudSyncSettings";
import type { ShareRemovalNotices } from "../shell/useShareRemovalNotices";
import type { AboutNotices } from "../workbench/About";
import type { AccessContext } from "../workbench/accessReason";
import {
  SharingView,
  type OpenedShare,
  type ShareMount,
  type SharingFocus,
} from "../workbench/SharingView";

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
  onClose: () => void;
}) {
  const { tab, onTabChange } = props;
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
          <div
            role="tablist"
            aria-label="Sync and sharing"
            className="ml-2 flex items-center gap-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "sync"}
              data-testid="canvas-sync-tab"
              onClick={() => onTabChange("sync")}
              className={`rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors ${
                tab === "sync" ? "bg-selected text-ink" : "text-muted hover:bg-hover hover:text-ink"
              }`}
            >
              Sync
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "sharing"}
              data-testid="canvas-sharing-tab"
              onClick={() => onTabChange("sharing")}
              className={`rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors ${
                tab === "sharing"
                  ? "bg-selected text-ink"
                  : "text-muted hover:bg-hover hover:text-ink"
              }`}
            >
              Sharing
            </button>
          </div>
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
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {tab === "sync" ? (
          <CloudSyncSettings
            workspaceId={props.workspaceId}
            cloud={props.cloud}
            agents={props.agents}
          />
        ) : (
          <SharingView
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
        )}
      </div>
    </Overlay>
  );
}
