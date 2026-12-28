import { confirmWords } from "@dohc/interface-words/confirmations";
import { noticesWords } from "@dohc/interface-words/notices";
import type { NoticeMark } from "@dohc/workspace-contracts/relay";
import { workspaceWords } from "@dohc/interface-words/workspace";
import { workspaceName } from "../chats/workspaceName";
import type { CaptureEvent } from "../server/captureQueue";
import type { WorkspaceList } from "../server/workspaceList";
import { failureNotice, type PhoneNotice } from "./phoneNotice";
import type { ToastMessage } from "./Toast";

// Which toast the app shows. One shows at a time. A toast holding the only Undo for a change stays until it's closed
// or another Undo replaces it: any other toast waits behind it and shows once it closes. Every other toast keeps its
// row in Notices, so waiting loses nothing.

export interface ToastSlots {
  readonly shown: ToastMessage | null;
  /** The latest other toast, behind a toast holding an Undo. */
  readonly waiting: ToastMessage | null;
}

export const NO_TOASTS: ToastSlots = { shown: null, waiting: null };

/**
 * Done on a Notice from the server: its toast, with Undo, shows only once the phone has kept the dismissal. One not
 * kept shows nothing here; the store reports why. Undo's restore is made after the dismissal, so it lands after it.
 */
export async function markDone(
  mark: (noticeId: string, mark: NoticeMark) => Promise<boolean>,
  noticeId: string,
  show: (message: ToastMessage) => void,
): Promise<void> {
  if (await mark(noticeId, "dismissed"))
    show(doneToast(noticeId, () => void mark(noticeId, "restore")));
}

/** The toast after Done on a Notice from the server: its only Undo, which restores it. */
export function doneToast(noticeId: string, restore: () => void): ToastMessage {
  return {
    id: `done:${noticeId}`,
    tone: "success",
    title: noticesWords.markedDone,
    holdsUndo: true,
    action: { label: confirmWords.undo, onPress: restore },
  };
}

export function showToast(slots: ToastSlots, message: ToastMessage): ToastSlots {
  if (message.holdsUndo) {
    // An Undo replaces whatever shows. Another toast it covers waits; an older Undo goes.
    const covered = slots.shown && !slots.shown.holdsUndo ? slots.shown : slots.waiting;
    return { shown: message, waiting: covered };
  }
  if (slots.shown?.holdsUndo) return { shown: slots.shown, waiting: message };
  return { shown: message, waiting: null };
}

/** Takes back the toast with this id, shown or waiting. */
export function hideToast(slots: ToastSlots, id: string): ToastSlots {
  if (slots.shown?.id === id) return { shown: slots.waiting, waiting: null };
  if (slots.waiting?.id === id) return { shown: slots.shown, waiting: null };
  return slots;
}

/** Closes the toast shown; one waiting behind it shows. */
export function closeToast(slots: ToastSlots): ToastSlots {
  return { shown: slots.waiting, waiting: null };
}

/** Keep account-wide notices, including Done with Undo, when switching homes. */
export function clearWorkspaceToasts({ shown, waiting }: ToastSlots): ToastSlots {
  if (waiting?.workspaceId !== undefined) waiting = null;
  return shown?.workspaceId !== undefined ? { shown: waiting, waiting: null } : { shown, waiting };
}

/** Another home's capture shows a toast that names it. A refusal still needs an unread Notice across the account. */
export function captureFeedback(
  event: CaptureEvent,
  currentWorkspaceId: string | null,
  list: WorkspaceList,
  open?: (saved: { readonly path: string; readonly objectId: string }) => void,
): { toast?: ToastMessage; notice?: PhoneNotice } {
  const { workspaceId, kind, seq } = event;
  const here = workspaceId === currentWorkspaceId;
  const id = `capture:${kind}:${seq}`;
  const home =
    list.status === "ready" && list.workspaces.find((w) => w.workspaceId === workspaceId);
  const action =
    here && event.kind === "saved" && open
      ? { label: workspaceWords.captureOpen, onPress: () => open(event) }
      : undefined;
  if (event.kind === "saved" && event.canvas && !event.canvas.placed) {
    const { title } = event;
    const body = workspaceWords.captureUnconfirmed(event.canvas.title);
    return {
      ...(here ? { toast: { id, workspaceId, tone: "failure", title, body, action } } : {}),
      notice: {
        ...failureNotice(id, title, body),
        ...(home ? { folder: workspaceName(home) } : {}),
      },
    };
  }
  if (event.kind !== "refused") {
    const waits =
      event.kind === "queued" && event.forPhotos
        ? workspaceWords.capturePhotoWaiting
        : workspaceWords.captureQueuedBody;
    // For a home chosen in the form, which isn't the open one.
    if (!here) {
      if (!home) return {};
      const name = workspaceName(home);
      return {
        toast: {
          id,
          tone: "success",
          ...(event.kind === "saved"
            ? { title: event.title, titleLines: 2, body: workspaceWords.captureSavedIn(name) }
            : {
                title: workspaceWords.captureQueuedIn(name),
                body: waits,
              }),
        },
      };
    }
    return {
      toast: {
        id,
        workspaceId,
        tone: "success",
        ...(event.kind === "saved"
          ? {
              title: event.title,
              titleLines: 2,
              body: event.canvas
                ? workspaceWords.capturePlaced(event.canvas.title)
                : workspaceWords.captureSaved,
              landed: true,
              action,
            }
          : {
              title: event.canvasTitle
                ? workspaceWords.captureQueuedToCanvas(event.canvasTitle)
                : workspaceWords.captureQueued,
              body: waits,
            }),
      },
    };
  }
  const title = workspaceWords.captureFailed(event.title);
  const body = [event.reason, workspaceWords.captureRecovery].filter(Boolean).join(" ");
  return {
    ...(here ? { toast: { workspaceId, id, tone: "failure", title, body } } : {}),
    notice: { ...failureNotice(id, title, body), ...(home ? { folder: workspaceName(home) } : {}) },
  };
}
