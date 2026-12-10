import { useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  draftNeedsReview,
  DraftReview,
  LIVE_OFF,
  NamedDocumentEditor,
} from "./NamedDocumentEditor";
import { DiscardDraft } from "./DiscardDraft";
import { Icon } from "./icons";
import { openLinkDocument } from "./linkLive";
import { useLiveNote, type LiveNoteDoor } from "./liveNote";
import { linkRefusalCode } from "./namedRecipient";
import { LINK_REFUSALS, type LinkRefusalCode } from "@dohc/security-contract/link-refusal";

const FILE_GONE = "This file moved or was removed. Ask its owner for a new link.";
const COULD_NOT_OPEN =
  "dohc could not open this file for editing. Retry in a moment. If it keeps happening, ask the owner.";

/**
 * Keep this mounted after access changes so the local draft remains recoverable.
 * `barSlot` is the page's bar, where Done and the saved state go. `onOpenChange` hears when the
 * file is first live in the editor, so the page shows its read-only text until then. `otherWay` is offered
 * beside Try again when editing could not start. `gone` says the shared files no longer list it.
 */
export function LinkDocumentEditor({
  discriminator,
  path,
  available,
  gone,
  onClose,
  barSlot,
  onOpenChange,
  otherWay,
  resolveImage,
}: {
  discriminator: string;
  path: string;
  available: boolean;
  gone?: boolean;
  onClose(): void;
  barSlot?: HTMLElement | null;
  onOpenChange?(open: boolean): void;
  otherWay?: ReactNode;
  resolveImage?: (src: string) => string | null;
}) {
  const door: LiveNoteDoor | null = available
    ? {
        async admit(signal) {
          try {
            return { kind: "open", session: await openLinkDocument(discriminator, path, signal) };
          } catch (error) {
            return { kind: "refused", code: linkRefusalCode(error) };
          }
        },
      }
    : null;
  const note = useLiveNote(door, `${discriminator}\n${path}`);
  const { session } = note;
  // The link door refuses only with link codes, or none.
  const error =
    note.phase === "refused" ? ((note.code as LinkRefusalCode | null) ?? "could-not-open") : null;
  const hasFile = session !== null && note.shown;
  useEffect(() => {
    onOpenChange?.(hasFile);
  }, [hasFile, onOpenChange]);
  const readable = error === "link_live_unavailable" || error === "link_live_stopped";
  const bar = (
    <>
      {note.phase === "opening" && (
        <p className="named-document-status" role="status">
          Opening the file…
        </p>
      )}
      <button className="handoff-button secondary" onClick={() => note.leave(onClose)}>
        Done
      </button>
    </>
  );
  return (
    <>
      {barSlot ? createPortal(bar, barSlot) : <div className="header-actions">{bar}</div>}
      {!available && (
        <p className="edit-alert" role="alert">
          {gone
            ? FILE_GONE
            : "Editing is no longer available. Copy any unsynced changes before closing this file."}
        </p>
      )}
      {error && !gone && (
        <div className="edit-notice" role="alert">
          <span className="tile bad">
            <Icon name="alert" />
          </span>
          <div>
            <p className="edit-notice-title">
              {error === "could-not-open"
                ? COULD_NOT_OPEN
                : error === "link_live_unavailable"
                  ? "dohc could not start editing this page."
                  : error === "link_live_stopped"
                    ? LIVE_OFF
                    : LINK_REFUSALS[error].error}
            </p>
            {readable && <p>You can still read and comment here.</p>}
            <div className="edit-notice-actions">
              {available && (
                <button className="handoff-button secondary" onClick={note.open}>
                  Try again
                </button>
              )}
              {otherWay}
              <button
                type="button"
                className="handoff-button secondary"
                onClick={() => note.leave(onClose)}
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}
      {session && (
        <NamedDocumentEditor
          key={session.id}
          session={session}
          path={path}
          link
          statusSlot={barSlot}
          bodyHidden={!note.shown}
          resolveImage={resolveImage}
        />
      )}
      {note.state && draftNeedsReview(note.state) && session && (
        <DraftReview session={session} className="draft-recovery">
          {available && (
            <button className="handoff-button secondary" onClick={() => note.leave(note.open)}>
              Open current file
            </button>
          )}
        </DraftReview>
      )}
      {note.leaving && <DiscardDraft cancel={note.leaving.cancel} confirm={note.leaving.confirm} />}
    </>
  );
}
