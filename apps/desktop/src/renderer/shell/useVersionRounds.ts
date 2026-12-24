import { useEffect, useRef, useState } from "react";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";

const LEFT_REASON =
  "A dohc window switched away while the version change was waiting, so nothing changed. Try again.";

// A version change from the CLI or the MCP reaches main, not this window, so
// main asks first (versionRounds.ts). The window saves its open edits and
// holds Collection writes as it does before its own switch, then answers.
// When the round ends, it moves to the version the change left active and
// lets go. Returns whether such a change is under way.
export function useVersionRounds(
  workspaceId: string,
  beginLineageOperation: () => Promise<() => void>,
  onWorkspaceStateChanged: (activeVersionId?: string) => void,
): boolean {
  const [changing, setChanging] = useState(false);
  const begin = useRef(beginLineageOperation);
  const changed = useRef(onWorkspaceStateChanged);
  begin.current = beginLineageOperation;
  changed.current = onWorkspaceStateChanged;

  useEffect(() => {
    // Each open round's release, or null while the window is still saving.
    const holds = new Map<number, (() => void) | null>();
    const unsubscribe = bridge().onVersionRound((message) => {
      const { roundId } = message;
      if (message.kind === "end") {
        if (!holds.has(roundId)) return;
        const release = holds.get(roundId);
        holds.delete(roundId);
        setChanging(holds.size > 0);
        if (message.changed) changed.current(message.activeVersionId);
        release?.();
        return;
      }
      if (message.workspaceId !== workspaceId) {
        void bridge()
          .answerVersionRound({ roundId, ready: true })
          .catch(() => undefined);
        return;
      }
      holds.set(roundId, null);
      setChanging(true);
      void begin
        .current()
        .then(
          (release) => {
            // Main gave up waiting, or the window moved on.
            if (!holds.has(roundId)) return release();
            holds.set(roundId, release);
            return bridge().answerVersionRound({ roundId, ready: true });
          },
          (error: unknown) => {
            holds.delete(roundId);
            setChanging(holds.size > 0);
            const reason = ipcErrorMessage(
              error,
              "A dohc window could not save its open edits, so nothing changed.",
            );
            return bridge().answerVersionRound({
              roundId,
              ready: false,
              reason: reason.slice(0, 1000),
            });
          },
        )
        .catch(() => undefined);
    });
    // It can answer from here on, so main asks it.
    void bridge()
      .joinVersionRounds({ workspaceId })
      .catch(() => undefined);
    // Leaving the workspace lets go of its holds, so a change still waiting
    // on this window must not run on its earlier ready: if the window came
    // back, it would edit without holding while the change ran.
    return () => {
      unsubscribe();
      for (const [roundId, release] of holds) {
        void bridge()
          .answerVersionRound({ roundId, ready: false, reason: LEFT_REASON })
          .catch(() => undefined);
        release?.();
      }
      holds.clear();
      setChanging(false);
      void bridge()
        .joinVersionRounds({ workspaceId: null })
        .catch(() => undefined);
    };
  }, [workspaceId]);
  return changing;
}
