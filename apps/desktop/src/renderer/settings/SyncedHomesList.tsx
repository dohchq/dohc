import { Cloud } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { CloudSyncedHomesResult } from "../../ipc/bridgeContract";
import { buildSyncCode } from "../../workspaces/syncCode";
import { bridge } from "../bridge";
import { SecondaryButton } from "../ui/controls";

type Home = CloudSyncedHomesResult["homes"][number] & { code: string };

// The homes this account keeps on its server that this computer doesn't have
// yet. Picking one fills in its workspace code. A failed read lists nothing,
// and the code field still works. `account` names the signed-in account; a
// change of account, here or in another window, clears the list and reads
// it again, so no other account's homes stay on screen.
export function SyncedHomesList(props: {
  account: string;
  onPick: (code: string) => void;
  disabled?: boolean;
}) {
  const [homes, setHomes] = useState<Home[]>([]);
  const [reads, setReads] = useState(0);
  const readSequence = useRef(0);
  useEffect(
    () =>
      bridge().onCloudSessionChanged(({ phase }) => {
        readSequence.current += 1;
        setHomes([]);
        if (phase === "ready") setReads((count) => count + 1);
      }),
    [],
  );
  useEffect(() => {
    const sequence = ++readSequence.current;
    setHomes([]);
    bridge()
      .listCloudSyncedHomes({})
      .then(({ homes: listed }) => {
        if (readSequence.current !== sequence) return;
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
      readSequence.current += 1;
    };
  }, [props.account, reads]);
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
