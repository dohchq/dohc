import { useEffect, useRef, useState } from "react";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { isMain, workReferences } from "../../canvasLayout";
import type { OwnerAppPublicationResult } from "../../ipc/ownerAppPublicationContract";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import type { ListedPerson } from "../sharePerson";
import { PrimaryButton, SecondaryButton, SectionLabel, RetryRow } from "../ui/controls";
import { useRequestSequence } from "../useRequestSequence";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { readLayout, resolveCardsReporting } from "./canvasStore";

type Approval = Extract<OwnerAppPublicationResult, { kind: "canvasPrepared" }>;
type Included = Extract<OwnerAppPublicationResult, { kind: "canvasApps" }>["apps"][number];

export function CanvasShareApps({
  workspaceId,
  canvasId,
  person,
  focus,
  close,
}: {
  workspaceId: string;
  canvasId: string;
  person: ListedPerson;
  /** A Notice opened it, so the keyboard goes there too. */
  focus?: boolean;
  close: () => void;
}) {
  const { shareId, grantId } = person;
  const requests = useRequestSequence([workspaceId, grantId]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [review, setReview] = useState<Approval | null>(null);
  const pending = useRef<string | null>(null);
  const discard = (approvalId: string) =>
    bridge()
      .publishOwnerApp({ action: "cancel", workspaceId, approvalId })
      .catch(() => {});
  useEffect(
    () => () => {
      if (pending.current) void discard(pending.current);
    },
    [workspaceId],
  );
  const inventory = useWorkspaceQuery(useWorkspaceSession(), {
    key: `canvas-apps:${canvasId}:${grantId}:${person.generation}`,
    load: async () => {
      const current = await bridge().publishOwnerApp({
        action: "list",
        workspaceId,
        canvasGrantId: grantId,
      });
      if (current.kind !== "canvasApps")
        throw Error(
          "Check that this person still has access and the sharing server supports canvas apps.",
        );
      const roots = new Map<string, string>();
      const layout = await readLayout(workspaceId, canvasId).catch(() => null);
      const placed = new Set(layout ? workReferences(layout.layout.cards) : []);
      const included = new Map(current.apps.map((app) => [app.reference, app]));
      const { sources, missed } = await resolveCardsReporting(workspaceId, [
        ...new Set([...placed, ...included.keys()]),
      ]);
      for (const [reference, source] of sources)
        // A share gives Main's apps, so one resolved in another version stays out.
        if (source.kind === "app" && isMain(source.versionId) && !isSharedWithMePath(source.path))
          roots.set(reference, source.path);
      return {
        generation: current.generation,
        roots,
        included,
        placed,
        missed: missed || !layout,
        references: [...new Set([...roots.keys(), ...included.keys()])],
      };
    },
  });
  const current = inventory.value;
  // It opens under the invite form, which can fill the dialog.
  const section = useRef<HTMLElement>(null);
  const loaded = !!current;
  useEffect(() => {
    if (focus && loaded) section.current?.focus({ preventScroll: true });
    section.current?.scrollIntoView?.({ block: "nearest" });
  }, [focus, loaded]);
  const act = async (work: () => Promise<OwnerAppPublicationResult>) => {
    if (busy) return;
    const token = requests.next();
    setBusy(true);
    setProblem(null);
    pending.current = null;
    setReview(null);
    try {
      const result = await work();
      if (!requests.isCurrent(token)) {
        if (result.kind === "canvasPrepared") void discard(result.approvalId);
        return;
      }
      if (result.kind === "canvasPrepared") {
        pending.current = result.approvalId;
        setReview(result);
      } else if (result.kind === "published" || result.kind === "withdrawn")
        await inventory.retry();
      else if (result.kind !== "cancelled") throw Error("Reopen the share and try again.");
    } catch (error) {
      if (requests.isCurrent(token)) {
        setProblem(
          ipcErrorMessage(
            error,
            "Could not change this app. Check that its lists are active and shared with this person.",
          ),
        );
        await inventory.retry();
      }
    } finally {
      if (requests.isCurrent(token)) setBusy(false);
    }
  };
  const remove = (app: Included) =>
    act(() =>
      bridge().publishOwnerApp({
        action: "withdraw",
        workspaceId,
        publicationId: app.publicationId,
        expectedAuthorityRevision: app.authorityRevision,
      }),
    );
  return (
    <section
      ref={section}
      tabIndex={-1}
      aria-label={`Apps for ${person.name}`}
      className="flex flex-col gap-2 py-2 text-[13px]"
    >
      <div className="flex items-center justify-between gap-2">
        <SectionLabel as="h3" className="m-0 min-w-0 break-words">
          Apps for {person.name}
        </SectionLabel>
        <SecondaryButton size="compact" disabled={busy} onClick={close}>
          Done
        </SecondaryButton>
      </div>
      {inventory.error ? (
        <RetryRow testId="canvas-apps-failed" onRetry={() => void inventory.retry()}>
          {ipcErrorMessage(inventory.error, "Could not read shared apps.")}
        </RetryRow>
      ) : !current || inventory.pending ? (
        <span role="status">Reading apps…</span>
      ) : (
        <>
          {current.missed && !review ? (
            <RetryRow testId="canvas-apps-missed" onRetry={() => void inventory.retry()}>
              Some widgets could not be read.
            </RetryRow>
          ) : null}
          {current.references.length ? (
            <p className="m-0 text-muted">
              They get the built app without internet access. Only list actions you’ve shared with
              them can run. File access stays the same. To restore a removed app, include it again.
            </p>
          ) : (
            <p className="m-0 text-muted">Place an app on this canvas to include it.</p>
          )}
          {current.references.map((reference) => {
            const appRoot = current.roots.get(reference);
            const included = current.included.get(reference);
            const selected = review?.canvas.reference === reference ? review : null;
            return (
              <div key={reference} className="flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-ink" title={appRoot}>
                    {appRoot ?? `Unavailable app · ${reference.slice(0, 8)}`}
                  </span>
                  {included ? <span className="text-muted">Included</span> : null}
                  {appRoot && current.placed.has(reference) && !selected ? (
                    <SecondaryButton
                      size="compact"
                      disabled={busy || !!review}
                      onClick={() =>
                        void act(() =>
                          bridge().publishOwnerApp({
                            workspaceId,
                            action: "prepare",
                            shareId,
                            grantId,
                            appRoot,
                            canvas: {
                              reference,
                              generation: current.generation,
                              expectedCurrentPublicationId: included?.publicationId ?? null,
                            },
                          }),
                        )
                      }
                    >
                      Review
                    </SecondaryButton>
                  ) : null}
                  {included && !selected ? (
                    <SecondaryButton
                      size="compact"
                      disabled={busy || !!review}
                      onClick={() => void remove(included)}
                    >
                      Remove
                    </SecondaryButton>
                  ) : null}
                </div>
                {selected ? (
                  <>
                    <p className="m-0 text-muted">
                      This shares the build from Main. Later edits won’t change this build until you
                      update it.
                    </p>
                    {selected.capabilities.map((cap) =>
                      cap.kind === "dataset" ? (
                        <div key={cap.datasetId}>
                          Requested actions for {cap.name} ·{" "}
                          {cap.operations.map((op) => op.name).join(", ")}
                        </div>
                      ) : null,
                    )}
                    <div className="flex gap-2">
                      <PrimaryButton
                        size="compact"
                        disabled={busy}
                        onClick={() =>
                          void act(() =>
                            bridge().publishOwnerApp({
                              action: "approve",
                              workspaceId,
                              approvalId: selected.approvalId,
                              candidateDigest: selected.candidateDigest,
                            }),
                          )
                        }
                      >
                        {included ? "Update app" : "Include app"}
                      </PrimaryButton>
                      <SecondaryButton
                        size="compact"
                        disabled={busy}
                        onClick={() =>
                          void act(() =>
                            bridge().publishOwnerApp({
                              action: "cancel",
                              workspaceId,
                              approvalId: selected.approvalId,
                            }),
                          )
                        }
                      >
                        Cancel
                      </SecondaryButton>
                    </div>
                  </>
                ) : null}
              </div>
            );
          })}
        </>
      )}
      {busy ? <span role="status">Checking app…</span> : null}
      {problem ? (
        <p role="alert" className="m-0 text-danger">
          {problem}
        </p>
      ) : null}
    </section>
  );
}
