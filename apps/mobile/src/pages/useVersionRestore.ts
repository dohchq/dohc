import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { noticesWords } from "@dohc/interface-words/notices";
import { useCallback } from "react";
import { useSignIn } from "../account/AccountProvider";
import { useShowToast } from "../notices/Toast";
import { shownProblem } from "../server/client";
import { fileWriteOperations, fileWriteRefusalText, newFileRequestId } from "../server/fileWrites";
import { views, type WorkspaceData } from "../server/workspaceData";
import { useProblemText } from "../workspace/useView";
import { withPageClosed } from "./openPages";

export const versionTime = (ms: number, timeStyle: "short" | "medium" = "short") =>
  new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle });

interface Restore {
  readonly path: string;
  readonly objectId: string;
  readonly momentId: string;
  readonly expectedHeadMomentId: string;
  /** The same for every try of one restore, so a lost answer never restores twice. */
  readonly requestId: string;
}

type Outcome =
  | { readonly kind: "restored" }
  | { readonly kind: "changed" }
  | { readonly kind: "unsent" }
  | { readonly kind: "ended" }
  | { readonly kind: "failed"; readonly text: string; readonly retry: boolean };

/** Restores a page's earlier version, and offers Undo, which restores what the page held just before. */
export function useVersionRestore() {
  const signIn = useSignIn();
  const showToast = useShowToast();
  const problemText = useProblemText();

  const run = useCallback(
    async (
      active: WorkspaceData,
      input: Restore,
      restored: (restoredMomentId: string) => void,
    ): Promise<Outcome> => {
      const current = () => signIn.isCurrent() && active.isOpen();
      if (!current()) return { kind: "ended" };
      const { workspaceId } = active;
      try {
        const result = await withPageClosed({ workspaceId, path: input.path }, async (warm) => {
          if (!current()) return null;
          // A lost reply or a refusal from Main can still leave new text on
          // the server copy. Keep open editors closed until the read settles.
          let refresh = true;
          try {
            const answer = await fileWriteOperations(signIn.client, workspaceId).restorePageVersion(
              input,
            );
            refresh = answer.ok || answer.refusal === "restore-refused";
            return answer;
          } finally {
            if (refresh && current()) {
              active.invalidate(views.files);
              active.invalidate(views.documentCollections);
              const page = views.page(input.path);
              if (warm) await active.refresh(page, { invalidate: true });
              else active.invalidate(page, true);
            }
          }
        });
        if (!current() || result === null) return { kind: "ended" };
        if (result === "unsent") return { kind: "unsent" };
        if (result.ok) {
          if (result.restoredMomentId) restored(result.restoredMomentId);
          return { kind: "restored" };
        }
        if (result.refusal === "stale-object") return { kind: "changed" };
        return {
          kind: "failed",
          text:
            result.refusal === "restore-unavailable"
              ? documentWords.versionUnavailable
              : fileWriteRefusalText(result.refusal),
          retry: result.refusal === "live-active" || result.refusal === "live-unsettled",
        };
      } catch (error) {
        const problem = shownProblem(error);
        if (!current() || problem === null) return { kind: "ended" };
        return { kind: "failed", text: problemText(problem), retry: true };
      }
    },
    [problemText, signIn],
  );

  return useCallback(
    (active: WorkspaceData, version: Restore & { readonly savedAtMs: number }) => {
      const { savedAtMs, ...input } = version;
      const { path, objectId } = input;
      return run(active, input, (restoredMomentId) => {
        const id = `version:${restoredMomentId}`;
        const undo: Restore = {
          path,
          objectId,
          momentId: restoredMomentId,
          expectedHeadMomentId: restoredMomentId,
          requestId: newFileRequestId(),
        };
        const offerUndo = () =>
          showToast({
            id,
            tone: "success",
            title: documentWords.restoredVersion(versionTime(savedAtMs)),
            holdsUndo: true,
            workspaceId: active.workspaceId,
            action: { label: confirmWords.undo, onPress: () => void undoRestore() },
          });
        const undoRestore = async () => {
          const outcome = await run(active, undo, () =>
            showToast({
              id,
              tone: "success",
              title: confirmWords.restoredFile(path.split("/").pop() ?? path),
            }),
          );
          // Its Undo closed with the tap, and nothing was undone.
          if (outcome.kind === "unsent") offerUndo();
          else if (outcome.kind === "changed" || outcome.kind === "failed")
            showToast({
              id,
              tone: "failure",
              title: documentWords.couldntUndoRestore,
              body: outcome.kind === "changed" ? documentWords.undoRestoreChanged : outcome.text,
              workspaceId: active.workspaceId,
              ...(outcome.kind === "failed" &&
                outcome.retry && {
                  action: { label: noticesWords.tryAgain, onPress: () => void undoRestore() },
                }),
            });
        };
        offerUndo();
      });
    },
    [run, showToast],
  );
}
