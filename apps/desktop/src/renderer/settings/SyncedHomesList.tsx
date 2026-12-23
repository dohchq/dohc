import { Check, Cloud } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { CloudSyncedHomesResult } from "../../ipc/bridgeContract";
import { buildSyncCode } from "../../workspaces/syncCode";
import { bridge } from "../bridge";
import { RetryRow, SecondaryButton } from "../ui/controls";
import { useRequestSequence } from "../useRequestSequence";

type Home = CloudSyncedHomesResult["homes"][number] & { code: string };

// The join screen owns the session and clears the whole form on a switch.
export function SyncedHomesList(props: {
  account: string;
  selected?: string;
  onPick: (home: Home) => void;
  // The account has one home to choose. The join screen picks it unless the
  // person already chose something.
  onOnlyHome?: (home: Home) => void;
  disabled?: boolean;
}) {
  const [homes, setHomes] = useState<Home[] | "loading" | "failed">("loading");
  const [reads, setReads] = useState(0);
  const requests = useRequestSequence([props.account, reads]);
  const onlyHome = useRef(props.onOnlyHome);
  onlyHome.current = props.onOnlyHome;
  useEffect(() => {
    const request = requests.next();
    setHomes("loading");
    bridge()
      .listCloudSyncedHomes({})
      .then(({ homes: listed }) => {
        if (!requests.isCurrent(request)) return;
        const available = listed.flatMap((home) => {
          try {
            return [{ ...home, code: buildSyncCode(home) }];
          } catch {
            return [];
          }
        });
        setHomes(listed.length && !available.length ? "failed" : available);
        if (listed.length === 1 && available[0]) onlyHome.current?.(available[0]);
      })
      .catch(() => {
        if (requests.isCurrent(request)) setHomes("failed");
      });
  }, [props.account, reads, requests]);

  if (homes === "failed") {
    return (
      <RetryRow
        testId="synced-homes-failed"
        onRetry={() => setReads((count) => count + 1)}
        disabled={props.disabled}
      >
        <span role="alert">dohc could not load your synced homes.</span>
      </RetryRow>
    );
  }
  if (homes === "loading" || homes.length === 0) {
    return (
      <p role="status" className="m-0 text-xs leading-relaxed text-muted">
        {homes === "loading"
          ? "Looking for synced homes…"
          : "No other synced homes are available for this account."}
      </p>
    );
  }
  const counts = new Map<string, number>();
  for (const home of homes) {
    const name = home.name?.trim() || home.workspaceId;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return (
    <div data-testid="synced-homes" className="flex max-h-48 flex-col gap-1.5 overflow-y-auto">
      {homes.map((home) => {
        const selected = home.code === props.selected;
        const name = home.name?.trim() || home.workspaceId;
        return (
          <SecondaryButton
            key={home.workspaceId}
            data-testid="synced-home"
            aria-pressed={selected}
            disabled={props.disabled}
            onClick={() => props.onPick(home)}
            className="flex w-full items-center gap-2 text-left aria-pressed:border-ink aria-pressed:bg-selected aria-pressed:text-ink"
          >
            <Cloud size={14} aria-hidden className="shrink-0" />
            <span className="min-w-0 flex-1 break-words">
              {name}
              {home.pendingRoot ? (
                <span className="block text-xs text-muted">Finish download</span>
              ) : null}
              {(counts.get(name) ?? 0) > 1 ? (
                <span className="block break-all text-xs text-muted">{home.workspaceId}</span>
              ) : null}
            </span>
            {selected ? <Check size={14} aria-hidden className="shrink-0" /> : null}
          </SecondaryButton>
        );
      })}
    </div>
  );
}
