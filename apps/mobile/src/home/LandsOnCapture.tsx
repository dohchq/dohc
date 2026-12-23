import { useState, useSyncExternalStore, type ReactNode } from "react";
import { useAccountStores } from "../account/AccountProvider";
import { Landed } from "../Landed";

/** Settles its child each time the server saves a capture to this workspace's Incoming while the child is on screen. */
export function LandsOnCapture({
  workspaceId,
  children,
}: {
  workspaceId: string;
  children: ReactNode;
}) {
  const { captureQueue } = useAccountStores();
  const event = useSyncExternalStore(captureQueue.subscribe, () => captureQueue.state().lastEvent);
  const seq = event?.seq ?? 0;
  const [seen, setSeen] = useState(seq);
  const [landed, setLanded] = useState(0);
  if (seq !== seen) {
    setSeen(seq);
    if (event?.kind === "saved" && event.workspaceId === workspaceId) setLanded(seq);
  }
  return landed ? (
    <Landed key={landed} style={{ flexGrow: 1 }}>
      {children}
    </Landed>
  ) : (
    children
  );
}
