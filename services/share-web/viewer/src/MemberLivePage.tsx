import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { yDocToMarkdown } from "@dohc/ydoc-projection/browser-editor";
import { NamedDocumentEditor } from "./NamedDocumentEditor";
import { DiscardDraft, UNSENT_EDITS } from "./DiscardDraft";
import { UnsentEditsRow } from "./UnsentEdits";
import { Toast } from "./Toast";
import { useLiveNote, type LiveNoteDoor } from "./liveNote";
import { memberDocument, memberPageReady, openMemberPage } from "./memberLive";
import type { LivePageTarget } from "./memberLive";

const WAITS_FOR_HOST = "live-document-without-lineage",
  WAITING = "Editing starts once the owner's dohc is online.";
// Why the host would not take a page, in the desktop's words. A code dohc does not know gets no reason.
const HOST_REFUSAL_REASONS: Readonly<Record<string, string>> = {
  live_host_full: "The server is editing too many pages right now.",
  live_paused_by_owner: "The owner paused live editing for this page.",
  "document-unavailable": "The page moved or was deleted.",
  [WAITS_FOR_HOST]: "Open this page on a computer once to edit it here.",
  paused: "Live editing is paused for this page. Resume it in dohc to edit here.",
  "conflict-parent-withheld":
    "A conflict was resolved in this page, so live editing can't resume. Open Live documents in dohc to make a copy that can go live.",
  "session-host-diverged":
    "The server's copy of this workspace no longer matches the synced one, so live editing stopped. Contact the server's operator.",
  "note-format-old":
    "This page uses an old note format. It is rebuilt the next time its owner opens it in dohc.",
};
const READ_ONLY = "live_hosting_unsupported";

/**
 * A member's page at Edit. The page's settled text shows until the live
 * editor has it. When the host will not take the page, the text stays and a
 * band under the header says so, with Try again, and a toast says why. A
 * page waiting for its owner's dohc shows a ring in that band, raises
 * its toast after LIVE_HOST_WAIT_REPORT_MS, and opens by itself once ready.
 * `leave` runs an action that would close the page, asking first when an
 * unsent edits would go with them. While dohc cannot send them, they show in
 * `draftSlot`, above the page, named `draftName`, with Copy, Download and Discard. Discard
 * acts at once and hands the text to `onUnsent` as discarded, whose row offers Undo. When the
 * page closes or opens again for any other reason, such as Try again, a lower level, an ended
 * membership or an ended session, `onUnsent` gets the text that has not reached the workspace.
 */
export default function MemberLivePage({
  target,
  accountId,
  path,
  draftName,
  readView,
  statusSlot,
  bandSlot,
  draftSlot,
  toastSlot,
  leave,
  onUnsent,
}: {
  target: LivePageTarget;
  accountId: string;
  path: string;
  draftName: string;
  readView: ReactNode;
  statusSlot: HTMLElement | null;
  bandSlot: HTMLElement | null;
  draftSlot: HTMLElement | null;
  toastSlot: HTMLElement | null;
  leave: MutableRefObject<((action: () => void) => void) | null>;
  onUnsent(text: string, discarded?: boolean): void;
}) {
  const onUnsentRef = useRef(onUnsent);
  onUnsentRef.current = onUnsent;
  const name = path.slice(path.lastIndexOf("/") + 1);
  const owner = "workspaceId" in target,
    place = owner ? target.workspaceId : target.grantId;
  const door: LiveNoteDoor = {
    async admit(signal, later) {
      const target = owner ? { workspaceId: place } : { grantId: place };
      const admitted = await openMemberPage(target, path, signal);
      if (admitted.kind === "open" || admitted.kind === "owner") {
        const opened = memberDocument({
          target,
          path,
          accountId,
          admission: admitted,
          onRefused: (code) => (owner || code !== WAITS_FOR_HOST ? later(code) : undefined),
        });
        return { kind: "open", session: opened.session };
      }
      if (admitted.kind === "preparing") return admitted;
      // The owner's dohc starts the page's live history once it is online. The relay holds each wait open until then.
      if (admitted.code === WAITS_FOR_HOST && !owner)
        return { kind: "waiting", ready: (signal) => memberPageReady(place, path, signal) };
      return { kind: "refused", code: admitted.code };
    },
    // The editor closes at once, so nothing more is sent. Text that had not reached the workspace stays with the person.
    keep: (doc, discarded) => onUnsentRef.current(yDocToMarkdown(doc), discarded),
  };
  const note = useLiveNote(door, `${owner ? "owner" : "member"}\n${place}\n${path}\n${accountId}`);
  const { session, state } = note;
  useEffect(() => {
    leave.current = note.leave;
    return () => {
      leave.current = null;
    };
  }, [leave, note.leave]);
  const [dismissed, setDismissed] = useState<string | null>(null);

  const refused = note.phase === "refused" && note.code !== READ_ONLY,
    waiting = note.phase === "waiting";
  const reason = refused
    ? note.code !== null && Object.hasOwn(HOST_REFUSAL_REASONS, note.code)
      ? HOST_REFUSAL_REASONS[note.code]!
      : null
    : waiting
      ? WAITING
      : null;
  // The owner's "open this page on a computer once" needs no toast: the band says it.
  const toastKey = `${note.phase}:${note.refusals}`;
  const toast =
    dismissed !== toastKey && (refused ? note.code !== WAITS_FOR_HOST : waiting && note.waitedLong);
  // Waiting for the owner's dohc is a state dohc is fixing, not a failure. The desktop titles it the same.
  const toastTitle = waiting
    ? `Waiting to edit "${name}"`
    : `dohc could not open "${name}" for editing`;
  const toastBody = reason ? `${reason} You can still read it.` : "You can still read it.";
  // The band says why the page is read-only. While dohc waits for the owner's dohc it is already trying, so only a refusal offers Try again.
  const band = waiting
    ? WAITING
    : reason
      ? toastBody
      : `dohc could not open this page for editing. ${toastBody}`;
  return (
    <>
      {statusSlot &&
        !session &&
        note.phase === "opening" &&
        createPortal(
          <p className="named-document-status" role="status">
            Opening the file…
          </p>,
          statusSlot,
        )}
      {/* A refusal shows here even after the page went live. A stopped session puts its own state in the band. */}
      {bandSlot &&
        (refused || waiting) &&
        createPortal(
          <>
            <p role="status">
              {waiting && <span className="live-ring" aria-hidden="true" />}
              {band}
            </p>
            {refused && (
              <button type="button" onClick={note.open}>
                Try again
              </button>
            )}
          </>,
          bandSlot,
        )}
      {!note.shown && readView}
      {session && (
        <NamedDocumentEditor
          key={session.id}
          session={session}
          path={path}
          link
          statusSlot={statusSlot}
          quietWhenSaved
          bandSlot={bandSlot}
          bodyHidden={!note.shown}
          onReopen={note.open}
        />
      )}
      {/* A live session keeps saving, and the header says "Saving changes…". The person needs the draft only once dohc cannot send it. */}
      {session &&
        state &&
        state.status !== "live" &&
        state.unsent &&
        draftSlot &&
        createPortal(
          <UnsentEditsRow
            name={draftName}
            path={path}
            text={yDocToMarkdown(session.doc)}
            onDiscard={note.discard}
          />,
          draftSlot,
        )}
      {toast &&
        toastSlot &&
        createPortal(
          <Toast
            title={toastTitle}
            body={toastBody}
            {...(waiting ? { tone: "warning" as const } : {})}
            onRetry={note.open}
            onDismiss={() => setDismissed(toastKey)}
          />,
          toastSlot,
        )}
      {note.leaving && (
        <DiscardDraft
          words={UNSENT_EDITS}
          cancel={note.leaving.cancel}
          confirm={note.leaving.confirm}
        />
      )}
    </>
  );
}
