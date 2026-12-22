import { useEffect, useLayoutEffect, useReducer, useRef } from "react";
import type {
  DirectWriteRow,
  PushShareDirectWritesResult,
  ShareDirectWriteAnswerDelivery,
} from "../../ipc/bridgeContract";
import { readError } from "../../ipc/errorWords";
import { bridge } from "../bridge";

export type DirectWriteNoticeKind =
  | "direct-write-stale"
  | "direct-write-refused"
  | "direct-write-failed"
  | "direct-write-unavailable";

// How a shared-view refresh left the view: refreshed (or not a shared view),
// found the share ended, or failed, was damaged, or was overtaken.
// "held" and "level-changed" come only from a held pull; see SharedViewPulled.
export type ShareViewRefresh = "current" | "ended" | "changed" | "stale" | "held" | "level-changed";

export interface DirectWriteNotice {
  kind: DirectWriteNoticeKind;
  // A state that needs the person, though nothing failed, shows as a warning with a title.
  tone?: "warning";
  title?: string;
  message: string;
  retry: (() => void) | null;
  send: { label: string; run: () => void } | null;
}

// After a save in an Edit share view, main pushes the change to a
// Collection's own files straight into the owner's workspace (ADR 0013), and
// this shell shows how it ended. A write that went is silent: the save
// already showed it. A stale or refused write stays for Send changes, and its
// notice offers that.
//
// The engine's journal keeps every change until a push decides it, so the
// view also pushes when it opens: changes from before this session go then.
export function useShareDirectWrites(input: {
  workspaceId: string;
  sharedView: boolean;
  // A joined workspace, where a member's new pages take this path too.
  membership?: boolean;
  workspaceName: string;
  // An Edit share view that has not ended and whose grant is readable.
  enabled: boolean;
  // A joined workspace while another account is signed in. Main sends
  // nothing then, so the view pushes when the joined account is back.
  otherAccount?: boolean;
  ready: boolean;
  ownerName: string;
  refreshShareView(): Promise<ShareViewRefresh>;
  checkShareAccess(): Promise<ShareViewRefresh>;
  sendShareChanges(): Promise<void>;
  showNotice(notice: DirectWriteNotice): void;
}): void {
  const latest = useRef(input);
  latest.current = input;
  const pushOnOpen = useRef<(() => Promise<void>) | null>(null);
  const acknowledgments = useRef<ShareDirectWriteAnswerDelivery[]>([]);
  const [shownRevision, didShow] = useReducer((revision: number) => revision + 1, 0);

  useEffect(() => {
    if (!input.sharedView || !input.ready) return;
    const workspaceId = input.workspaceId;
    let disposed = false;
    const isCurrent = () => !disposed && latest.current.workspaceId === workspaceId;

    const push = async (): Promise<void> => {
      if (!isCurrent() || !latest.current.ready) return;
      if (!latest.current.enabled) {
        await report({ status: "unavailable" });
        return;
      }
      try {
        await bridge().pushShareDirectWrites({ workspaceId });
      } catch (error) {
        await report({
          status: "failed",
          writes: [],
          errorMessage: readError(error).words ?? "",
          lasting: false,
          pagesWaiting: null,
        });
      }
    };

    const report = async (
      result: PushShareDirectWritesResult,
      delivery?: ShareDirectWriteAnswerDelivery,
    ): Promise<void> => {
      if (!isCurrent() || !latest.current.ready) return;
      const { ownerName, refreshShareView, membership, workspaceName } = latest.current;
      const notices: DirectWriteNotice[] = [];
      const showNotice = (notice: DirectWriteNotice) => {
        notices.push(notice);
      };
      let refresh = false;
      try {
        const sendAsProposal = {
          label: "Propose all changes",
          run: () => {
            if (!isCurrent()) return;
            if (!latest.current.enabled) void report({ status: "unavailable" });
            else void latest.current.sendShareChanges();
          },
        };
        const reportAccess = (access: ShareViewRefresh): boolean => {
          if (!isCurrent() || (access !== "ended" && access !== "changed")) return false;
          // A member's unsent pages wait in the journal. The relay takes
          // them only at Edit, so they go when Edit returns and the view
          // pushes again.
          if (membership && access === "changed") {
            // A push the relay refused counts what waits. One the view never sent, at a level below Edit, cannot.
            const pages = result.status === "failed" ? result.pagesWaiting : null;
            showNotice({
              kind: "direct-write-unavailable",
              tone: "warning",
              title: `You can no longer edit ${workspaceName}`,
              message: `${pages === null ? "Your unsent pages stay" : pages === 1 ? "1 unsent page stays" : `${pages} unsent pages stay`} on this computer. They send when members can edit again.`,
              retry: null,
              send: null,
            });
            return true;
          }
          showNotice({
            kind: "direct-write-unavailable",
            message:
              access === "ended"
                ? `Your access to this share ended. Your unsent Collection changes stay in this workspace. Ask ${ownerName} to share it again.`
                : `Your access to this share changed. Your unsent Collection changes stay in this workspace. Ask ${ownerName} for Edit access, then return to this window.`,
            retry: null,
            send: null,
          });
          return true;
        };
        const needsCheck =
          result.status === "unavailable" ||
          result.status === "failed" ||
          result.writes.some((write) => write.result === "refused");
        if (needsCheck) {
          const access = await latest.current
            .checkShareAccess()
            .catch((): ShareViewRefresh => "stale");
          if (!isCurrent() || reportAccess(access)) return;
        }
        if (needsCheck && (result.status === "unavailable" || !latest.current.enabled)) {
          // Any 404 on the way to the relay reads as unavailable, so only the
          // access check can say the share ended. It then shows it ended.
          showNotice({
            kind: "direct-write-failed",
            message: `dohc could not send your Collection changes to ${ownerName}.`,
            retry: latest.current.enabled ? () => void push() : null,
            send: null,
          });
          return;
        }
        const stale = result.writes.filter((write) => write.result === "stale");
        const refused = result.writes.filter(
          (write): write is Extract<DirectWriteRow, { result: "refused" }> =>
            write.result === "refused",
        );
        if (stale.length > 0) {
          // Bring in the owner's version, so the person sees what changed.
          refresh = true;
          const draft = stale.length === 1 ? stale[0]!.recoveredDraftPath : null;
          showNotice({
            kind: "direct-write-stale",
            message: draft
              ? `The name ${writeLabel(stale[0]!)} is already taken. Your draft is saved in ${draft} on this computer. ${draftNext(draft)}`
              : `${stale.length === 1 ? "The file" : "The files"} ${writesLabel(stale)} changed before your update reached ${ownerName}. Check the new version. A proposal includes all pending file changes in this share.`,
            retry: draft ? null : () => void push(),
            send: sendAsProposal,
          });
        }
        const lasting = result.status === "failed" && result.lasting;
        // A lasting failure shares the refused row, so it carries the refusal too.
        const refusal = refused.length > 0 ? refusalSentence(refused) : "";
        if (refused.length > 0 && !lasting) {
          showNotice({
            kind: "direct-write-refused",
            message: `${refusal} A proposal includes all pending file changes in this share.`,
            retry: () => void push(),
            send: sendAsProposal,
          });
        }
        if (result.status !== "failed") return;
        showNotice(
          lasting
            ? {
                kind: "direct-write-refused",
                message: `${refusal ? `${refusal} ` : ""}This share from ${ownerName} does not accept Collection changes directly. A proposal includes all pending file changes in this share.`,
                retry: () => void push(),
                send: sendAsProposal,
              }
            : {
                kind: "direct-write-failed",
                message: `dohc could not send ${waitingLabel(result.pagesWaiting)} to ${ownerName}.${result.errorMessage ? ` ${result.errorMessage}` : ""}`,
                retry: () => void push(),
                send: null,
              },
        );
      } finally {
        if (notices.length && isCurrent() && latest.current.ready) {
          const claimed = delivery ? await delivery.claim() : true;
          if (claimed) {
            if (!isCurrent() || !latest.current.ready) await delivery?.release();
            else {
              for (const notice of notices) latest.current.showNotice(notice);
              if (refresh) void refreshShareView().catch(() => undefined);
              if (delivery) {
                acknowledgments.current.push(delivery);
                didShow();
              }
            }
          }
        }
      }
    };

    pushOnOpen.current = push;
    const inFlight = new Set<string>();
    const unsubscribe = bridge().onShareDirectWritesPushed((event, delivery) => {
      if (event.workspaceId !== workspaceId || inFlight.has(event.answerId)) return;
      inFlight.add(event.answerId);
      void report(event.result, delivery)
        .catch((error) => console.error("[desktop] direct-write feedback failed:", error))
        .finally(() => inFlight.delete(event.answerId));
    }, workspaceId);
    return () => {
      disposed = true;
      pushOnOpen.current = null;
      unsubscribe();
    };
  }, [input.workspaceId, input.sharedView, input.ready]);

  useEffect(() => {
    // Anything a closed view left unsent goes once this workspace is ready.
    if (input.sharedView && input.enabled && input.ready && !input.otherAccount)
      void pushOnOpen.current?.();
  }, [input.sharedView, input.enabled, input.ready, input.workspaceId, input.otherAccount]);

  useLayoutEffect(() => {
    // A committed Notice is shown even if readiness or workspace changed.
    // Acknowledge before passive subscription cleanup can release its claim.
    for (const delivery of acknowledgments.current.splice(0)) {
      void delivery
        .acknowledge()
        .catch((error) => console.error("[desktop] direct-write acknowledgment failed:", error));
    }
  }, [shownRevision]);
}

// Why the relay refused: its reason alone, which already starts with the
// file's path, or the file when the relay gave no reason.
function refusalSentence(
  refused: ReadonlyArray<Extract<DirectWriteRow, { result: "refused" }>>,
): string {
  const reason = refused[0]!.reason.trim().replace(/[.\s]+$/u, "");
  const changes = refused.length === 1 ? "your change" : `${refused.length} of your changes`;
  return reason
    ? `The server did not accept ${changes}: ${reason}.`
    : `The server did not accept your change to ${writesLabel(refused)}.`;
}

function waitingLabel(pages: number | null): string {
  if (pages === null) return "your Collection changes";
  return pages === 1 ? "your page" : `your ${pages} pages`;
}

// The name a person knows a write by: its Collection's folder for a new
// Collection, else the folder and file, as "packing/automations.yaml".
function writeLabel(write: DirectWriteRow): string {
  if (write.paths.length > 1) {
    return write.paths[0]!.split("/").slice(-2, -1)[0] ?? write.paths[0]!;
  }
  const path = write.result === "stale" ? write.stalePath : write.paths[0]!;
  return path.split("/").slice(-2).join("/");
}

// The engine names a page's kept draft "Page draft …" and a record's
// "Record draft …", so the next step follows the draft.
function draftNext(draft: string): string {
  return draft.slice(draft.lastIndexOf("/") + 1).startsWith("Page draft ")
    ? "Use New page to create another page."
    : "Use New record to create another record.";
}

function writesLabel(writes: readonly DirectWriteRow[]): string {
  const first = writeLabel(writes[0]!);
  return writes.length === 1 ? first : `${first} and ${writes.length - 1} more`;
}
