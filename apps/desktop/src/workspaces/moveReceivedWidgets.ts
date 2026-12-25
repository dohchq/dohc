import type { MoveWidgets } from "@dohc/workspace-contracts/canvas";
import { actionRefusedError } from "../ipc/errorWords";

const statusOf = (error: unknown) =>
  error instanceof Error && "status" in error && typeof error.status === "number"
    ? error.status
    : null;

/**
 * Asks the server to move and resize widgets on a canvas someone shared, in the owner's own
 * layout. The window and the person's agent both send this request, and the server decides what
 * it may change. False when a widget changed since `from`, so nothing moved.
 */
export async function moveReceivedWidgets(
  post: (path: string, init: RequestInit) => Promise<unknown>,
  shareId: string,
  moves: MoveWidgets,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    await post(`/sync/shares/${encodeURIComponent(shareId)}/canvas-moves`, {
      method: "POST",
      body: JSON.stringify(moves),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    return true;
  } catch (error) {
    const status = statusOf(error);
    if (status === 409) return false;
    if (status === 403)
      throw actionRefusedError("You need Edit access to move widgets on this canvas.", error);
    // A server from before this request answers as it does for a share that ended.
    if (status === 404)
      throw actionRefusedError(
        "Your server couldn't move this widget. Your access may have ended, or the server may need an update.",
        error,
      );
    throw error;
  }
}
