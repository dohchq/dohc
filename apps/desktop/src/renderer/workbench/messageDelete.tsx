import { Trash2 } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { MESSAGE_DELETE_FAILED } from "@dohc/security-contract/message-delete";
import type { ChatMessageRecord } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { useSeenWidget } from "../canvas/seen";
import { ipcErrorMessage } from "../ipcError";
import { Overlay } from "../Overlay";
import { DangerButton, FieldError, SecondaryButton } from "../ui/controls";
import {
  ConfirmActions,
  ConfirmationCard,
  ConfirmationHead,
  confirmPanel,
  FOCUS_RING,
  useOpeningFocus,
} from "../ui/ConfirmDialog";
import { chatAuthorLabel, TOOLBAR_BUTTON } from "./chatMessages";

// Whether the reader owns the open workspace and it syncs, so they delete any
// message in it. Elsewhere they delete nothing.
const OwnerDeletes = createContext(false);
type Deletable = { id: string; deletedAtMs?: number };
type DeletedHere = { at: ReadonlyMap<string, number>; mark: (messageId: string) => void };
const NONE_DELETED: DeletedHere = { at: new Map(), mark: () => {} };
const DeletedHere = createContext<DeletedHere>(NONE_DELETED);

/**
 * Offers Delete on every message below to the owner of a workspace that
 * syncs. Deleting asks the server to stop serving the text, so a workspace
 * that never synced, or a share view, offers none.
 */
export function MessageDeleteRole(props: { owner: boolean; children: ReactNode }) {
  const [at, setAt] = useState(NONE_DELETED.at);
  const deleted = useMemo(
    () => ({ at, mark: (id: string) => setAt((was) => new Map(was).set(id, Date.now())) }),
    [at],
  );
  return (
    <OwnerDeletes.Provider value={props.owner}>
      <DeletedHere.Provider value={deleted}>{props.children}</DeletedHere.Provider>
    </OwnerDeletes.Provider>
  );
}

/**
 * Delete for the messages of a Group or a file's Comments, for the
 * workspace's owner. The relay decides each delete; this only leaves Delete
 * off where it would refuse.
 */
export function useMessageDelete(input: {
  workspaceId: string;
  // Who the reader is in this chat, as its reactions name them.
  viewerAuthorId: string;
  // False where no one deletes, such as a chat with an agent.
  enabled: boolean;
}): {
  action: (message: ChatMessageRecord, testId: string) => ReactNode;
  dialog: ReactNode;
  shown: <T extends Deletable>(messages: T[]) => T[];
} {
  const { workspaceId, viewerAuthorId, enabled } = input;
  const { at, mark } = useContext(DeletedHere);
  const shown = useMemo(() => {
    const marked = new WeakMap<Deletable[], Deletable[]>();
    return <T extends Deletable>(messages: T[]) => {
      if (at.size === 0) return messages;
      const known = marked.get(messages);
      if (known) return known as T[];
      const next = messages.map((message) => {
        const deletedAtMs = at.get(message.id);
        if (deletedAtMs === undefined || message.deletedAtMs !== undefined) return message;
        return { ...message, body: "", deletedAtMs };
      });
      marked.set(messages, next);
      return next;
    };
  }, [at]);
  const owner = useContext(OwnerDeletes) && enabled;
  const [asking, setAsking] = useState<{ message: ChatMessageRecord; own: boolean } | null>(null);
  const action = useCallback(
    (message: ChatMessageRecord, testId: string) => {
      if (!owner || message.deletedAtMs !== undefined) return null;
      const own =
        message.authorKind === "human" &&
        viewerAuthorId !== "" &&
        message.authorUserId === viewerAuthorId;
      return (
        <button
          type="button"
          data-testid={testId}
          aria-label="Delete message"
          title="Delete message"
          onClick={() => setAsking({ message, own })}
          className={TOOLBAR_BUTTON}
        >
          <Trash2 size={14} strokeWidth={1.9} aria-hidden />
        </button>
      );
    },
    [owner, viewerAuthorId],
  );
  const dialog = asking ? (
    <MessageDeleteDialog
      key={asking.message.id}
      workspaceId={workspaceId}
      message={asking.message}
      own={asking.own}
      onDeleted={mark}
      onClose={() => setAsking(null)}
    />
  ) : null;
  return { action, dialog, shown };
}

function MessageDeleteDialog(props: {
  workspaceId: string;
  message: ChatMessageRecord;
  // The reader's own message keeps "this"; another's names its author.
  own: boolean;
  onDeleted: (messageId: string) => void;
  onClose: () => void;
}) {
  const id = useId();
  const widget = useSeenWidget();
  const [deleting, setDeleting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  const panelRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useOpeningFocus(() => confirmRef.current);
  // The confirm was disabled while the delete ran; Try again takes focus back.
  useEffect(() => {
    if (failure) confirmRef.current?.focus();
  }, [failure]);

  async function remove() {
    if (deleting) return;
    setDeleting(true);
    setFailure(null);
    const end = widget?.writing();
    try {
      // Nothing here changes until the relay answers.
      await bridge().deleteMessage({
        workspaceId: props.workspaceId,
        threadId: props.message.threadId,
        messageId: props.message.id,
      });
      widget?.mine(props.message.id);
      props.onDeleted(props.message.id);
      if (alive.current) props.onClose();
    } catch (cause) {
      if (!alive.current) return;
      // What failed leads, whatever the cause's words say.
      const words = ipcErrorMessage(cause, MESSAGE_DELETE_FAILED);
      setFailure(
        words.startsWith(MESSAGE_DELETE_FAILED) ? words : `${MESSAGE_DELETE_FAILED} ${words}`,
      );
      setDeleting(false);
    } finally {
      end?.([]);
    }
  }

  const quote = props.message.body.replace(/\s+/gu, " ").trim();
  return (
    <Overlay
      // While the delete runs, only its answer closes the dialog.
      onClose={deleting ? undefined : props.onClose}
      panelRef={panelRef}
      panelProps={confirmPanel(`${id}-title`, `${id}-body`)}
    >
      <ConfirmationCard icon={Trash2} intent="danger" testId="message-delete">
        <ConfirmationHead
          titleId={`${id}-title`}
          bodyId={`${id}-body`}
          title={
            props.own
              ? "Delete this message?"
              : `Delete ${chatAuthorLabel(props.message)}'s message?`
          }
        >
          {/* The dialog covers the message, so it shows what it deletes. */}
          {quote ? (
            <p
              data-testid="message-delete-quote"
              className="m-0 truncate border-l-2 border-line pl-2"
            >
              {quote}
            </p>
          ) : null}
          <p className="m-0">
            This removes the message from this conversation for everyone. You can't undo it. People
            who already read it may keep a copy.
          </p>
        </ConfirmationHead>
        {failure ? (
          <FieldError id={`${id}-error`} testId="message-delete-error">
            {failure}
          </FieldError>
        ) : null}
        <ConfirmActions>
          <SecondaryButton
            data-testid="message-delete-cancel"
            className={FOCUS_RING}
            disabled={deleting}
            onClick={props.onClose}
          >
            Cancel
          </SecondaryButton>
          <DangerButton
            ref={confirmRef}
            data-testid="message-delete-confirm"
            className={FOCUS_RING}
            disabled={deleting}
            onClick={() => void remove()}
          >
            {deleting ? "Deleting…" : failure ? "Try again" : "Delete"}
          </DangerButton>
        </ConfirmActions>
      </ConfirmationCard>
    </Overlay>
  );
}
