import { useEffect, useState } from "react";

export type Control = "room" | "arrange" | "create";
/** A tap on a control that needs the server's answer, and the canvas it was for. New canvas is for none. */
export type Tap = { readonly control: Control; readonly canvasId: string | null };
type Confirmed = {
  readonly ready: boolean;
  readonly checking: boolean;
  /** The server could not be asked. */
  readonly failed: boolean;
};

/** What a waiting tap does now. It only ever acts on the canvas it was for, and never on a later one shown instead. */
export function tapStep(
  tap: Tap,
  now: Confirmed & { readonly visible: boolean; readonly canvasId: string | null },
): "drop" | "run" | "wait" | "fail" {
  if (!now.visible || (tap.canvasId !== null && tap.canvasId !== now.canvasId)) return "drop";
  if (now.ready) return "run";
  if (now.checking) return "wait";
  // An answer that the canvas is locked or gone needs no notice: the screen shows it.
  return now.failed ? "fail" : "drop";
}

/**
 * Lets a drawn canvas take a tap before the server has confirmed it. The tap waits, then acts once with what was
 * confirmed. A later tap replaces it, and leaving the canvas drops it.
 */
export function useConfirmedTaps(input: {
  readonly visible: boolean;
  readonly canvasId: string | null;
  confirmed(control: Control): Confirmed;
  run(control: Control): void;
  /** The server could not be asked, so there is nothing to wait for. */
  fail(): void;
  confirmFirst(canvasId: string): void;
}) {
  const { visible, canvasId, confirmed, run, fail, confirmFirst } = input;
  const [waiting, wait] = useState<Tap | null>(null);
  const step = waiting && tapStep(waiting, { visible, canvasId, ...confirmed(waiting.control) });
  // Runs after each commit: what it calls belongs to the render that confirmed the canvas.
  useEffect(() => {
    if (!waiting || step === "wait") return;
    wait(null);
    if (step === "run") run(waiting.control);
    if (step === "fail") fail();
  });
  return {
    waiting: waiting?.control ?? null,
    cancel: () => wait(null),
    tap(control: Control) {
      const next = { control, canvasId: control === "create" ? null : canvasId };
      wait(next);
      if (canvasId && control !== "create" && !confirmed(control).ready) confirmFirst(canvasId);
    },
  };
}
