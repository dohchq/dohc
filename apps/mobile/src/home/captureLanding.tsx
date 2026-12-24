import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { useAccountStores } from "../account/AccountProvider";
import { Landed } from "../Landed";

export interface CaptureLanding {
  /** The save to show landing, once its screen is in front, or 0. */
  readonly seq: number;
  /** The last one shown, so a card drawn again doesn't land again. */
  readonly shown: RefObject<number>;
}

/** The latest save to this workspace's Incoming since the screen opened, held until the screen is in front. */
export function useCaptureLanding(workspaceId: string | null, visible: boolean): CaptureLanding {
  const { captureQueue } = useAccountStores();
  const event = useSyncExternalStore(captureQueue.subscribe, () => captureQueue.state().lastEvent);
  const seq = event?.seq ?? 0;
  const [seen, setSeen] = useState(seq);
  const [saved, setSaved] = useState(0);
  const [landing, setLanding] = useState(0);
  if (seq !== seen) {
    setSeen(seq);
    if (event?.kind === "saved" && event.workspaceId === workspaceId) setSaved(seq);
  }
  if (visible && landing !== saved) setLanding(saved);
  const shown = useRef(0);
  return useMemo(() => ({ seq: landing, shown }), [landing]);
}

/** Settles Incoming's card or row once for each save its screen shows landing. */
export function LandsOnCapture({
  landing,
  children,
}: {
  landing: CaptureLanding;
  children: ReactNode;
}) {
  const [played, setPlayed] = useState(0);
  if (landing.seq > landing.shown.current && landing.seq !== played) setPlayed(landing.seq);
  useEffect(() => {
    if (played) landing.shown.current = played;
  }, [landing.shown, played]);
  return played ? (
    <Landed key={played} style={{ flexGrow: 1 }}>
      {children}
    </Landed>
  ) : (
    children
  );
}
