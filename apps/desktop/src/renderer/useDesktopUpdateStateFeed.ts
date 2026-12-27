import { useCallback, useEffect, useRef, useState } from "react";
import type { UpdateStateEvent } from "../ipc/bridgeContract";
import { bridge } from "./bridge";

export function useDesktopUpdateStateFeed(acceptLiveState?: (state: UpdateStateEvent) => void): {
  updateState: UpdateStateEvent | null;
  acceptUpdateResult: (state: UpdateStateEvent) => void;
} {
  const [updateState, setUpdateState] = useState<UpdateStateEvent | null>(null);
  const acceptRef = useRef<((state: UpdateStateEvent) => void) | null>(null);
  const acceptLiveStateRef = useRef(acceptLiveState);
  acceptLiveStateRef.current = acceptLiveState;
  const acceptUpdateResult = useCallback((state: UpdateStateEvent) => {
    acceptRef.current?.(state);
  }, []);

  useEffect(() => {
    const source = bridge();
    let live = true;
    let receivedNewerState = false;
    const accept = (state: UpdateStateEvent) => {
      receivedNewerState = true;
      setUpdateState(state);
    };
    acceptRef.current = accept;
    // Subscribe first. A live event or command result supersedes the initial snapshot.
    const unsubscribe = source.onUpdateState((state) => {
      if (!live) return;
      accept(state);
      acceptLiveStateRef.current?.(state);
    });
    void source.getUpdateState().then(
      (state) => {
        if (live && !receivedNewerState) setUpdateState(state);
      },
      () => undefined,
    );
    return () => {
      live = false;
      acceptRef.current = null;
      unsubscribe();
    };
  }, []);

  return { updateState, acceptUpdateResult };
}
