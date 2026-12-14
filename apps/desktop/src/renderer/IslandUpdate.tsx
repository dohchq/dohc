import { useEffect, useRef, useState } from "react";
import { CircleArrowUp } from "lucide-react";
import type { OwnerAppPublicationResult } from "@dohc/cli/app-publication";
import { bridge } from "./bridge";
import { ipcErrorMessage } from "./ipcError";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { SecondaryButton } from "./ui/controls";
import type { WorkspaceSession } from "./workspace/workspaceSession";
import { useWorkspaceQuery } from "./workspace/useWorkspaceQuery";

export type IslandUpdate = Extract<OwnerAppPublicationResult, { kind: "islandUpdate" }>;

/** The workspace's Workshop Island update, while one is available, read again on focus and when local apps change. */
export function useIslandUpdate(
  session: WorkspaceSession,
  workspaceId: string,
  enabled: boolean,
): { update: IslandUpdate; refresh: () => void } | null {
  const { value, retry } = useWorkspaceQuery(session, {
    key: `island-update:${workspaceId}:${enabled}`,
    manual: !enabled,
    load: async () => {
      const result = await bridge().publishOwnerApp({
        action: "updateIsland",
        workspaceId,
        check: true,
      });
      return result.kind === "islandUpdate" ? result : null;
    },
  });
  useEffect(() => {
    if (!enabled) return;
    const onFocus = () => void retry();
    window.addEventListener("focus", onFocus);
    const stop = bridge().onLocalAppsChanged((event) => {
      if (event.workspaceId === workspaceId) void retry();
    });
    return () => {
      window.removeEventListener("focus", onFocus);
      stop();
    };
  }, [enabled, retry, workspaceId]);
  return enabled && value?.state === "available"
    ? { update: value, refresh: () => void retry() }
    : null;
}

// The island's header control: what the update brings and replaces, then Update writes the files and opens the review.
export function IslandUpdateButton(props: {
  workspaceId: string;
  update: IslandUpdate;
  disabled?: boolean;
  onRefresh: () => void;
  onStaged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = useRef(props.workspaceId);
  shown.current = props.workspaceId;
  const { finish, notes = [], changed = [], refusal } = props.update;
  const update = async () => {
    const workspaceId = props.workspaceId;
    setBusy(true);
    setError(null);
    try {
      await bridge().publishOwnerApp({ action: "updateIsland", workspaceId });
      if (shown.current !== workspaceId) return;
      setOpen(false);
      props.onStaged();
    } catch (failure) {
      if (shown.current === workspaceId)
        setError(ipcErrorMessage(failure, "dohc could not update Workshop Island."));
    } finally {
      if (shown.current === workspaceId) {
        setBusy(false);
        props.onRefresh();
      }
    }
  };
  return (
    <>
      <SecondaryButton
        size="compact"
        data-testid="island-update"
        disabled={props.disabled}
        onClick={() => {
          setError(null);
          setOpen(true);
          props.onRefresh();
        }}
        className="inline-flex items-center gap-1 border-warning/40! bg-warning/10! font-medium text-warning! enabled:hover:bg-warning/20! enabled:hover:text-warning!"
      >
        <CircleArrowUp size={12} aria-hidden className="shrink-0" />
        {finish ? "Finish update" : "Update available"}
      </SecondaryButton>
      {open ? (
        <ConfirmDialog
          icon={CircleArrowUp}
          title={finish ? "Finish updating Workshop Island?" : "Update Workshop Island?"}
          confirmLabel={busy ? "Updating…" : finish ? "Finish update" : "Update"}
          confirmDisabled={busy || !!refusal}
          testId="island-update-dialog"
          cancelTestId="island-update-cancel"
          confirmTestId="island-update-confirm"
          onCancel={() => setOpen(false)}
          onConfirm={() => void update()}
          details={
            <div className="flex flex-col gap-3 text-[13px] text-ink">
              {notes.length ? (
                <section>
                  <h3 className="mb-1 text-[12px] text-muted">What's new</h3>
                  <ul className="m-0 list-disc pl-4">
                    {notes.map((note) => (
                      <li key={note}>{note}</li>
                    ))}
                  </ul>
                </section>
              ) : null}
              {changed.length ? (
                <section data-testid="island-update-changed">
                  <h3 className="mb-1 text-[12px] text-muted">
                    Files you changed. Update replaces them; History keeps your copies.
                  </h3>
                  <ul className="m-0 list-none p-0 font-mono text-[12px]">
                    {changed.map((path) => (
                      <li key={path}>{path}</li>
                    ))}
                  </ul>
                </section>
              ) : null}
              {refusal ? <p className="m-0 text-warning">{refusal}</p> : null}
              {error ? (
                <p role="alert" className="m-0 text-danger">
                  {error}
                </p>
              ) : null}
            </div>
          }
        >
          <p>
            {finish
              ? "The island's new files are in place. Review and approve them to finish."
              : "Update writes the new island files, then opens them for review. You keep your progress and your words in world.json."}
          </p>
          <p>
            You can restore the files from History. If this update changes the Collection, you can't
            undo that change after approval.
          </p>
        </ConfirmDialog>
      ) : null}
    </>
  );
}
