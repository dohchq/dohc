import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { HardDrive } from "lucide-react";
import type { CloudAccountUsage, SyncStatusResult } from "../../ipc/bridgeContract";
import { toldConditions } from "../../notices/conditions";
import { bridge } from "../bridge";
import { openLinkExternally } from "../linkActivation";
import { formatStorage } from "../settings/CloudUsageRow";
import type { StatusNotice } from "../workbench/NoticeCenter";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

// Storage only grows with a sync, so a finished sync asks again, no more often than this.
export const STORAGE_READ_MS = 5 * 60_000;
// Early enough to act on before uploads stop.
const NEARLY_FULL = 0.9;

// The signed-in account's storage while this home syncs with it, or null when
// nobody is signed in, sync is paused or the server doesn't say. Read apart for
// each session, so one account's figures never show under another, and again
// once a refusal starts or ends, so room just made never reads as still full.
export function useStorageUse(
  workspaceId: string,
  status: SyncStatusResult | null,
  sessionKey: string | null,
): CloudAccountUsage | null {
  const refused = status?.syncFailure?.cause === "limit-reached";
  const { value, retry } = useWorkspaceQuery(useWorkspaceSession(), {
    key: `storage-use:${workspaceId}:${sessionKey ?? ""}:${refused}`,
    manual: true,
    load: async () => {
      const result = await bridge().readServerAccountUsage({});
      return result.status === "available" ? result.usage : null;
    },
  });
  const syncedAtMs = status?.lastSyncedAtMs ?? null;
  const syncs =
    sessionKey !== null &&
    !status?.syncPause &&
    (refused || ["synced", "syncing", "local-changes", "conflict"].includes(status?.state ?? ""));
  // Each fresh query comes with its own retry and no figures, even for a key
  // seen before, so a read counts only for the query it filled.
  const lastRead = useRef<{
    retry: () => unknown;
    syncedAtMs: number | null;
    atMs: number;
  } | null>(null);
  useEffect(() => {
    if (!syncs || (!refused && syncedAtMs === null)) return;
    const read = () => {
      lastRead.current = { retry, syncedAtMs, atMs: Date.now() };
      void retry();
    };
    const last = lastRead.current;
    if (last?.retry !== retry) return read();
    if (last.syncedAtMs === syncedAtMs) return;
    // A sync soon after a read is read once the wait is over, not skipped.
    const waitMs = last.atMs + STORAGE_READ_MS - Date.now();
    if (waitMs <= 0) return read();
    const timer = setTimeout(read, waitMs);
    return () => clearTimeout(timer);
  }, [syncs, refused, syncedAtMs, retry]);
  return syncs ? (value ?? null) : null;
}

const used = (usage: CloudAccountUsage, limit: number) =>
  `Your account uses ${formatStorage(usage.storageBytes)} of ${formatStorage(limit)} of storage.`;

// What a refused upload adds once the server gives the figures. The limit may
// be another one, such as homes, so storage is named only when it is full enough
// to be the cause.
export function limitReachedWords(usage: CloudAccountUsage | null): string | null {
  const limit = usage?.storageLimitBytes;
  return usage && limit && usage.storageBytes >= limit * NEARLY_FULL ? used(usage, limit) : null;
}

function storageNotice(input: {
  place: string;
  usage: CloudAccountUsage | null;
  onOpenSyncSettings: (() => void) | undefined;
  onTold: () => void;
}): StatusNotice | null {
  const { place, usage, onOpenSyncSettings } = input;
  const limit = usage?.storageLimitBytes;
  if (!usage || !limit || usage.storageBytes < limit * NEARLY_FULL) return null;
  const full = usage.storageBytes >= limit;
  // A larger plan, or filling up after a warning, is news.
  const news = `${limit}:${full ? "full" : "nearly"}`;
  const told = toldConditions.get(place);
  if (told?.news === news && told.dismissed) return null;
  const tell = (dismissed: boolean) => {
    toldConditions.set(place, { news, dismissed });
    input.onTold();
  };
  const billingUrl = usage.billingUrl;
  return {
    id: "storage-limit",
    tone: "warning",
    title: full ? "Your storage is full" : "Your storage is almost full",
    body: `${used(usage, limit)} ${
      full
        ? "New changes can't sync until there is room."
        : "When it is full, new changes stop syncing."
    } Your existing work stays readable and exportable.`,
    actions: [
      ...(billingUrl
        ? [
            {
              label: "Manage plan",
              onClick: () => void openLinkExternally(billingUrl),
            },
          ]
        : []),
      ...(onOpenSyncSettings ? [{ label: "Sync settings", onClick: onOpenSyncSettings }] : []),
    ],
    target: { to: "sync-settings" },
    onDismiss: () => tell(true),
    onRead: () => tell(false),
    revision: news,
    Icon: HardDrive,
    ...(told?.news === news
      ? {}
      : {
          toast: {
            testId: "storage-limit-toast",
            actionTestId: "storage-limit-toast-action",
            closeLabel: "Dismiss storage notice",
          },
        }),
  };
}

// Adds the storage warning to the workspace's status rows. While the server
// refuses uploads, the failed sync's own row names the limit instead.
export function useWithStorageNotice(
  notices: readonly StatusNotice[],
  input: {
    workspaceId: string;
    usage: CloudAccountUsage | null;
    refused: boolean;
    onOpenSyncSettings: (() => void) | undefined;
  },
): readonly StatusNotice[] {
  const { workspaceId, usage, refused, onOpenSyncSettings } = input;
  const [toldRevision, toldChanged] = useReducer((revision: number) => revision + 1, 0);
  const onTold = useCallback(() => toldChanged(), []);
  const place = `${workspaceId}\0storage-limit`;
  const roomy =
    usage !== null &&
    (!usage.storageLimitBytes || usage.storageBytes < usage.storageLimitBytes * NEARLY_FULL);
  // Making room forgets the warning, so filling up again is announced again.
  useEffect(() => {
    if (roomy) toldConditions.delete(place);
  }, [roomy, place]);
  return useMemo(() => {
    const notice = refused ? null : storageNotice({ place, usage, onOpenSyncSettings, onTold });
    return notice ? [...notices, notice] : notices;
    // `toldRevision` rereads what was told.
  }, [notices, place, usage, refused, onOpenSyncSettings, onTold, toldRevision]);
}
