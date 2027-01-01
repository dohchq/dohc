import type { AddressedDatasetDescription } from "@dohc/cli/dataset";
import { Check, Table2 } from "lucide-react";
import { useState } from "react";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { dialogPanel, Overlay } from "../Overlay";
import { retainedOrphanedDraftPaths } from "../orphanedDrafts";
import { pendingEditorDraftPaths } from "../pendingEditorDrafts";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { PendingState } from "../ui/PendingState";
import { useCollectionTask } from "../useCollectionRequest";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { datasetPages } from "./canvasLibrary";
import { copyListApp, listAppChoices, matchingLists } from "./listAppCopy";
import type { CanvasContext } from "./types";

const action = {
  read: "Read records",
  edit: "Edit records",
  create: "Add records",
  delete: "Delete records",
  action: "Run action",
};

async function homeLists(workspaceId: string, signal: AbortSignal) {
  const lists: AddressedDatasetDescription[] = [];
  for await (const page of datasetPages(workspaceId, signal)) lists.push(...page);
  return lists;
}

// Look only at the saved approval and list descriptions. The hint is also
// available under live reload, without rescanning the home or reading rows.
// UseWithList checks the current source and its manifest when opened.
export async function findMatches(workspaceId: string, appRoot: string, signal: AbortSignal) {
  const status = await bridge().publishOwnerApp({
    action: "listLocal",
    workspaceId,
    appRoot,
    versionId: "main",
  });
  signal.throwIfAborted();
  const app =
    status.kind === "localListed" && status.publications.find((row) => row.approved && row.active);
  if (
    !app ||
    !("datasetCapability" in app) ||
    !app.datasetCapability.fieldNames ||
    app.external ||
    app.agent ||
    app.workSummary ||
    app.signIn
  )
    return [];
  const lists = await homeLists(workspaceId, signal);
  return matchingLists(app.datasetCapability, lists).choices.map((list) => list.name);
}

export function UseWithList({
  ctx,
  appRoot,
  title,
  onClose,
  onCopy,
}: {
  ctx: CanvasContext;
  appRoot: string;
  title: string;
  onClose: () => void;
  onCopy: (copy: { root: string; title: string }) => void;
}) {
  const { workspaceId } = ctx;
  const query = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify(["app-list-copy", workspaceId, appRoot]),
    load: async (signal) => {
      return listAppChoices(
        bridge(),
        workspaceId,
        appRoot,
        await homeLists(workspaceId, signal),
        signal,
      );
    },
  });
  const plan = query.value;
  const [selection, select] = useState<string>();
  const target =
    plan?.choices.find((list) => list.datasetId === selection) ??
    (plan?.choices.length === 1 ? plan.choices[0] : undefined);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const { run } = useCollectionTask();
  function copy() {
    if (!plan || !target) return;
    void run(
      setBusy,
      async (signal) => {
        const edits = [
          ...pendingEditorDraftPaths(workspaceId),
          ...retainedOrphanedDraftPaths(workspaceId),
        ];
        if (edits.some((path) => path.startsWith(appRoot + "/")))
          throw Error("Save or recover your changes to this app first.");
        const result = await copyListApp(bridge(), plan, target, title, signal);
        if (!signal.aborted) onCopy(result);
      },
      (cause) => setFailure(ipcErrorMessage(cause, "Couldn’t make the copy.")),
    );
  }
  return (
    <Overlay
      onClose={busy ? undefined : onClose}
      panelProps={{
        ...dialogPanel("Use with another list"),
        className:
          "dohc-pop-in dohc-elevated flex max-h-[calc(100dvh-80px)] w-[min(480px,calc(100vw-32px))] flex-col gap-4 overflow-auto rounded-xl border border-line bg-panel p-5 text-[13px] wrap-anywhere text-ink",
      }}
    >
      <header>
        <h2 className="m-0 text-base font-semibold">Use with another list</h2>
        <p className="m-0 mt-1 text-muted">
          Copy <strong className="text-ink">{title}</strong> to this canvas. The original keeps its
          list. Review access on the new widget before it can use any records.
        </p>
      </header>
      {query.error ? (
        <p role="alert">{ipcErrorMessage(query.error, "Couldn’t check this app.")}</p>
      ) : !plan || query.pending ? (
        <PendingState label="Checking lists…" />
      ) : (
        <>
          <div className="grid gap-1">
            <div className="dohc-section-label">Original</div>
            <strong>{plan.original.name}</strong>
            <span className="text-xs text-muted">{plan.original.datasetPath}</span>
          </div>
          <fieldset className="m-0 grid min-w-0 gap-2 border-0 p-0" disabled={busy}>
            <legend className="dohc-section-label mb-2">List for the copy</legend>
            {plan.choices.length ? (
              <div className="grid max-h-48 gap-1 overflow-y-auto overscroll-contain">
                {plan.choices.map((list) => (
                  <label
                    key={list.datasetId}
                    className="flex cursor-pointer items-center gap-3 rounded-lg border border-line p-3 hover:bg-hover has-checked:border-accent has-checked:bg-selected"
                  >
                    <input
                      type="radio"
                      name="copy-list"
                      checked={target === list}
                      onChange={() => {
                        setFailure(undefined);
                        select(list.datasetId);
                      }}
                      className="accent-accent"
                    />
                    <span className="grid flex-1">
                      <strong>{list.name}</strong>
                      <span className="text-xs text-muted">{list.datasetPath}</span>
                    </span>
                    <Table2 size={16} aria-hidden className="shrink-0 text-muted" />
                  </label>
                ))}
              </div>
            ) : (
              <p className="m-0 text-muted">
                No other list matches the fields, their settings and the requested actions.
              </p>
            )}
          </fieldset>
          <div className="grid gap-1.5">
            <div className="dohc-section-label">
              {target ? "Matching fields and actions" : "What needs to match"}
            </div>
            {plan.operations.map(({ name, display }) =>
              display ? (
                <div className="flex items-start gap-2" key={name}>
                  {target && (
                    <Check aria-hidden size={15} className="mt-0.5 shrink-0 text-success" />
                  )}
                  <span>
                    {action[display.kind]}
                    <span className="text-muted"> · {name}</span>
                    {display.fields.length > 0 && (
                      <span className="block text-xs text-muted">{display.fields.join(", ")}</span>
                    )}
                  </span>
                </div>
              ) : null,
            )}
          </div>
          {failure && (
            <div role="alert" className="text-danger">
              {failure}
            </div>
          )}
        </>
      )}
      <footer className="flex flex-wrap justify-end gap-2">
        <SecondaryButton onClick={onClose} disabled={busy}>
          Cancel
        </SecondaryButton>
        {query.error || failure ? (
          <SecondaryButton
            onClick={() => {
              setFailure(undefined);
              select(undefined);
              void query.retry();
            }}
          >
            Check again
          </SecondaryButton>
        ) : (
          <PrimaryButton disabled={!target || busy || query.pending} onClick={copy}>
            {busy ? "Checking copy…" : "Copy and review access"}
          </PrimaryButton>
        )}
      </footer>
    </Overlay>
  );
}
