import { Cloud } from "lucide-react";
import { useEffect, useState } from "react";
import type { CloudSyncedHomesResult } from "../../ipc/bridgeContract";
import { buildSyncCode } from "../../workspaces/syncCode";
import { bridge } from "../bridge";
import { SecondaryButton } from "../ui/controls";

type Home = CloudSyncedHomesResult["homes"][number] & { code: string };

// The homes this account keeps on its server that this computer doesn't have
// yet. Picking one fills in its workspace code. A failed read lists nothing,
// and the code field still works.
export function SyncedHomesList(props: { onPick: (code: string) => void; disabled?: boolean }) {
  const [homes, setHomes] = useState<Home[]>([]);
  useEffect(() => {
    let current = true;
    Promise.resolve()
      .then(() => bridge().listCloudSyncedHomes({}))
      .then(({ homes: listed }) => {
        if (!current) return;
        setHomes(
          listed.flatMap((home) => {
            try {
              return [{ ...home, code: buildSyncCode(home) }];
            } catch {
              return [];
            }
          }),
        );
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, []);
  if (homes.length === 0) return null;
  return (
    <div data-testid="synced-homes" className="flex flex-col gap-1.5">
      <p className="m-0 text-[12px] text-muted">Your synced homes</p>
      <div className="flex flex-wrap gap-2">
        {homes.map((home) => (
          <SecondaryButton
            key={home.workspaceId}
            data-testid="synced-home"
            disabled={props.disabled}
            onClick={() => props.onPick(home.code)}
            className="flex items-center gap-1.5"
          >
            <Cloud size={12} aria-hidden />
            {home.name ?? home.workspaceId}
          </SecondaryButton>
        ))}
      </div>
    </div>
  );
}
