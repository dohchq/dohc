import { useEffect, useRef } from "react";
import type { CheckSharedViewAccessResult } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { onAutomationButtonResult } from "../collections/useAutomationButtons";

const unverified = (): CheckSharedViewAccessResult => ({ status: "unverified" });
// What a pull says about the next one. "held" waited at the relay for news,
// so the next pull can start at once instead of in 30 s. "level-changed"
// saw the grant's level differ from the cached one: access is checked again.
export type SharedViewPulled = "held" | "level-changed" | "other";
export type SharedViewAccessScheduler = (() => Promise<CheckSharedViewAccessResult>) & {
  pull(): Promise<CheckSharedViewAccessResult>;
};

export function useSharedViewAccess(input: {
  workspaceId: string;
  enabled: boolean;
  relayFailed?: boolean;
  admission: { readonly superseded: boolean };
  onVerified(result: CheckSharedViewAccessResult): void;
  // `hold`: the pull may wait at the relay for news.
  pull(pressBurst: boolean, hold: boolean): Promise<SharedViewPulled>;
  // Ends that wait, so what is asked during it runs now.
  endWait(): void;
  followStatedLevel(): Promise<unknown>;
  onPersistentFailure(error: unknown): void;
}): SharedViewAccessScheduler {
  const latest = useRef(input);
  latest.current = input;
  const run = useRef<(access: boolean, pull: boolean) => Promise<CheckSharedViewAccessResult>>(
    async () => unverified(),
  );
  useEffect(() => {
    if (!input.enabled) return;
    let disposed = false;
    let paused = false;
    let failures = 0;
    let epoch = 0;
    let timer: number | undefined;
    let nextPullAt = Date.now() + 30_000;
    let lastReturnAt = -Infinity;
    let buttonPulls: number[] = [];
    let inFlight: Promise<CheckSharedViewAccessResult> | null = null;
    let followUp: Promise<CheckSharedViewAccessResult> | null = null;
    let queuedAccess = false;
    let queuedPull = false;
    let queuedBurst = false;
    let holding = false;
    // Whatever ends the reason for a wait ends the wait, in the workspace it began in.
    const stopWaiting = () => {
      if (holding) input.endWait();
      holding = false;
    };
    const isCurrent = () =>
      !disposed &&
      !input.admission.superseded &&
      latest.current.workspaceId === input.workspaceId &&
      latest.current.enabled;
    const visible = () => document.visibilityState !== "hidden";
    const clearTimer = () => {
      window.clearTimeout(timer);
      timer = undefined;
    };
    const schedule = () => {
      clearTimer();
      if (!isCurrent() || !visible() || paused) return;
      const due = Math.min(nextPullAt, buttonPulls[0] ?? Infinity);
      timer = window.setTimeout(
        () => {
          const pressBurst = (buttonPulls[0] ?? Infinity) <= Date.now();
          buttonPulls = buttonPulls.filter((at) => at > Date.now());
          // Keep all four Notice probes even after data changes. Settlements
          // after 20 seconds wait for focus, a changed pull or sign-in.
          void request(false, true, pressBurst);
        },
        Math.max(0, due - Date.now()),
      );
    };
    const check = (
      access: boolean,
      pull: boolean,
      pressBurst = false,
    ): Promise<CheckSharedViewAccessResult> => {
      if (!isCurrent() || !visible() || paused) return Promise.resolve(unverified());
      clearTimer();
      const returned = access && pull;
      if (returned) lastReturnAt = Date.now();
      const startedEpoch = epoch;
      inFlight = (async (): Promise<CheckSharedViewAccessResult> => {
        let result = unverified();
        try {
          let levelChanged = false;
          const accessCheck = async (run = access) => {
            if (!run) return;
            result = await bridge().checkSharedViewAccess({ workspaceId: input.workspaceId });
            if (!isCurrent() || startedEpoch !== epoch) return unverified();
            if (result.status !== "unverified") latest.current.onVerified(result);
          };
          const pullShare = async () => {
            if (!pull) return;
            const startedAt = Date.now();
            // The probes after a button press run on time, so nothing waits before the last.
            holding = !pressBurst && buttonPulls.length === 0;
            let pulled: SharedViewPulled;
            try {
              pulled = await latest.current.pull(pressBurst, holding);
            } finally {
              holding = false;
            }
            if (!isCurrent() || startedEpoch !== epoch) return unverified();
            failures = 0;
            // A pull that answers at once still waits a second before the next.
            nextPullAt =
              pulled === "other" && !(pressBurst && buttonPulls.length === 0)
                ? Date.now() + 30_000
                : Math.max(Date.now(), startedAt + 1_000);
            levelChanged = pulled === "level-changed";
          };
          // Access verification must not delay the opening pull.
          const completed = await Promise.allSettled([accessCheck(), pullShare()]);
          if (!isCurrent() || startedEpoch !== epoch) return unverified();
          // An access check that ran beside the pull may have read the level before it changed.
          if (levelChanged) {
            completed.push(...(await Promise.allSettled([accessCheck(true)])));
            if (result.status === "unverified") nextPullAt = Date.now() + 30_000;
          }
          if (!isCurrent() || startedEpoch !== epoch) return unverified();
          if (result.status === "needs-reopen") {
            paused = true;
            buttonPulls = [];
            return result;
          }
          if ((returned || levelChanged) && result.relayStatesMore)
            void Promise.resolve()
              .then(() => latest.current.followStatedLevel())
              .catch(() => undefined);
          for (const completion of completed)
            if (completion.status === "rejected") throw completion.reason;
          return result;
        } catch (error) {
          if (!isCurrent() || startedEpoch !== epoch) return unverified();
          buttonPulls = [];
          const errorKind =
            !!error && typeof error === "object" && "errorKind" in error ? error.errorKind : null;
          // The download goes on, and stops when no pull comes for it.
          if (errorKind === "file-arriving") {
            failures = 0;
            nextPullAt = Date.now() + 30_000;
            return unverified();
          }
          failures += 1;
          const backoff = Math.min(600_000, 30_000 * 2 ** Math.min(failures - 1, 5));
          nextPullAt = Date.now() + Math.min(600_000, backoff * (0.8 + Math.random() * 0.4));
          paused = errorKind === "unauthorized";
          if (paused || failures === 3) latest.current.onPersistentFailure(error);
          return unverified();
        } finally {
          inFlight = null;
          schedule();
        }
      })();
      return inFlight;
    };
    const request = (
      access: boolean,
      pull: boolean,
      pressBurst = false,
    ): Promise<CheckSharedViewAccessResult> => {
      if (!isCurrent() || !visible() || paused) return Promise.resolve(unverified());
      if (!inFlight) return check(access, pull, pressBurst);
      stopWaiting();
      queuedAccess ||= access;
      queuedPull ||= pull;
      queuedBurst ||= pressBurst;
      if (!followUp)
        followUp = inFlight.then(() => {
          const access = queuedAccess;
          const pull = queuedPull;
          const pressBurst = queuedBurst;
          queuedAccess = queuedPull = false;
          queuedBurst = false;
          followUp = null;
          return check(access, pull, pressBurst);
        });
      return followUp;
    };
    run.current = request;
    const onReset = () => {
      failures = 0;
      nextPullAt = Date.now() + 30_000;
      void request(true, true);
    };
    const onFocus = () => {
      if (!isCurrent() || !visible() || paused) return;
      const recovering = failures > 0;
      failures = 0;
      if (Date.now() - lastReturnAt < 5_000) {
        if (recovering) {
          nextPullAt = Date.now() + 30_000;
          schedule();
        }
        return;
      }
      onReset();
    };
    const onVisibility = () => {
      if (visible()) void request(true, true);
      else {
        buttonPulls = [];
        queuedBurst = false;
        clearTimer();
        stopWaiting();
      }
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onReset);
    document.addEventListener("visibilitychange", onVisibility);
    const stopSession = bridge().onCloudSessionChanged(({ phase }) => {
      epoch += 1;
      buttonPulls = [];
      queuedBurst = false;
      paused = phase === "changing";
      clearTimer();
      stopWaiting();
      if (phase === "ready") onReset();
    });
    const stopButtons = onAutomationButtonResult(input.workspaceId, (kind) => {
      if (!isCurrent() || !visible() || paused) return;
      if (kind === "settled") {
        void request(false, true);
        return;
      }
      buttonPulls = [2_000, 5_000, 10_000, 20_000].map((delay) => Date.now() + delay);
      if (!inFlight) schedule();
      else stopWaiting();
    });
    void request(true, true);
    return () => {
      disposed = true;
      clearTimer();
      stopWaiting();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onReset);
      document.removeEventListener("visibilitychange", onVisibility);
      stopSession();
      stopButtons();
    };
  }, [input.workspaceId, input.enabled, input.admission]);
  const recovery = useRef({
    workspaceId: input.workspaceId,
    admission: input.admission,
    failed: false,
  });
  useEffect(() => {
    if (
      recovery.current.workspaceId !== input.workspaceId ||
      recovery.current.admission !== input.admission
    ) {
      recovery.current = {
        workspaceId: input.workspaceId,
        admission: input.admission,
        failed: false,
      };
    }
    if (input.relayFailed === undefined) return;
    const recovered = recovery.current.failed && !input.relayFailed;
    recovery.current.failed = input.relayFailed;
    if (recovered && input.enabled && !input.admission.superseded) void run.current(true, true);
  }, [input.workspaceId, input.admission, input.enabled, input.relayFailed]);
  return Object.assign(() => run.current(true, false), { pull: () => run.current(false, true) });
}
