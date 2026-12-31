import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { cutText } from "@dohc/workspace-contracts/names";
import { X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { isPathTaken, isUnanswered } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { dialogPanel, Overlay } from "../Overlay";
import { basenameOf } from "../path";
import { IconButton, PrimaryButton, SecondaryButton } from "../ui/controls";
import { nextPagePath, pageFileStem } from "../workbench/new-file-name";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { NoteUnavailable } from "./canvasTakeNotes";
import { checkWalk, walkMarkdown, type Walk } from "./playRouteNotes";
import { holdTypeAhead } from "./typeAhead";
import type { CanvasContext, Placement } from "./types";

type Props = {
  ctx: CanvasContext;
  walk: Walk;
  title(p: Placement): string;
  close(): void;
  done(): void;
};

async function preview(ctx: CanvasContext, walk: Walk, signal: AbortSignal, name?: string) {
  const checked = await checkWalk(ctx, walk, signal);
  const { byId, steps, present, folders, pageProblem } = checked;
  const endpoint = (id: string) => cutText(fileDisplayName(byId.get(id)!.source.path), 48);
  const suggested = endpoint(walk.path.from) + " → " + endpoint(walk.path.destination);
  const used = new Set([...present, ...folders].map((p) => p.toLowerCase()));
  const platform = bridge().platform;
  const pathFor = (title: string) =>
    nextPagePath(ctx.folder, pageFileStem(title, platform), used, platform);
  const text = walkMarkdown(checked, pathFor(name ?? suggested));
  return { byId, steps, suggested, pathFor, pageProblem, text };
}

export function KeepPlayPath(props: Props) {
  // Play freezes its order on entry. A second placement added since then
  // can make a link ambiguous even though it isn't on the route map.
  const key = JSON.stringify([
    props.walk.trail,
    props.walk.cards.map((p) => [p.id, p.reference, p.source.path]),
  ]);
  return <Review key={key} {...props} />;
}

function Review({ ctx, walk, title, close, done }: Props) {
  const session = useWorkspaceSession();
  const [edited, setEdited] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const write = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => write.current?.abort(), [session]);
  const read = useWorkspaceQuery(session, {
    key: ctx.folder,
    load: (signal) => preview(ctx, walk, signal),
  });
  const page = read.value;
  const name = edited ?? page?.suggested ?? "";
  const relativePath = page?.pathFor(name);
  const problem = relativePath && page?.pageProblem(relativePath);
  const failure =
    error ??
    problem ??
    (read.error != null && ipcErrorMessage(read.error, "Couldn’t check this path."));
  const access = useWorkspaceQuery(session, {
    key: ctx.folder,
    manual: true,
    load: (signal) => preview(ctx, walk, signal, name),
  });
  const busy = saving || !!write.current;

  async function create() {
    if (write.current || !page || !relativePath || problem || !name.trim()) return;
    write.current = new AbortController();
    const { signal } = write.current;
    setSaving(true);
    setError(undefined);
    let path: string;
    let requested = false;
    try {
      // The Room, version, file identities or a link target may have changed
      // while the reader was choosing a title. Only write the reviewed bytes.
      await access.retry();
      if (signal.aborted) return;
      if (access.error) throw access.error;
      const fresh = access.value;
      if (!fresh || fresh.text !== page.text)
        throw new NoteUnavailable("The files changed. Reopen the preview to check the links.");
      if (fresh.pathFor(name) !== relativePath)
        throw new NoteUnavailable("That name is taken. Choose another title.");
      const refusal = fresh.pageProblem(relativePath);
      if (refusal) throw new NoteUnavailable(refusal);
      requested = true;
      const created = await bridge().createWorkspaceFile({
        workspaceId: ctx.workspaceId,
        expectedVersionId: "main",
        relativePath,
        initialText: page.text,
        exclusive: true,
      });
      path = created.path;
    } catch (cause) {
      if (signal.aborted) return;
      setSaving(false);
      if (requested && isUnanswered(cause)) {
        ctx.refresh();
        setError("Couldn’t confirm the save. Check Files for “" + basenameOf(relativePath) + "”.");
        return;
      }
      write.current = null;
      setError(
        isPathTaken(cause)
          ? "That name is taken. Choose another title."
          : ipcErrorMessage(cause, "Couldn’t create the page."),
      );
      return;
    }
    if (signal.aborted) return;
    ctx.refresh();
    done();
    const hold = holdTypeAhead({ workspaceId: ctx.workspaceId, versionId: "main", path }, false);
    ctx.open({ kind: "file", path }, undefined, "edit", hold);
    ctx.notice("Pair “" + fileDisplayName(path) + "” with another note in Find a path.");
  }

  return (
    <Overlay
      onClose={saving ? undefined : close}
      panelProps={{
        ...dialogPanel("Keep this path"),
        className:
          "dohc-elevated grid w-[min(500px,100%)] grid-cols-1 gap-4 rounded-2xl border border-line bg-panel p-5 text-sm text-ink",
      }}
    >
      <header className="flex items-center justify-between">
        <h2 className="font-serif text-2xl">Keep this path</h2>
        <IconButton aria-label="Close" disabled={saving} onClick={close}>
          <X size={16} />
        </IconButton>
      </header>
      {page && relativePath && (
        <>
          <label className="flex flex-col gap-1 text-xs text-muted">
            Page title
            <input
              className="rounded-lg border border-line bg-bg p-2 text-sm text-ink"
              dir="auto"
              value={name}
              disabled={busy}
              onChange={(event) => {
                setEdited(event.currentTarget.value);
                setError(undefined);
              }}
            />
          </label>
          <div className="max-h-[40vh] select-text overflow-auto rounded-xl bg-bg p-3 [overflow-wrap:anywhere]">
            <ol className="list-decimal space-y-3 pl-5 marker:text-muted">
              {page.steps.map(({ from, to, reason }) => (
                <li key={from}>
                  <bdi>{title(page.byId.get(from)!)}</bdi> → <bdi>{title(page.byId.get(to)!)}</bdi>
                  {reason && (
                    <p className="text-muted" dir="auto">
                      {reason}
                    </p>
                  )}
                </li>
              ))}
            </ol>
            <details className="mt-3 text-xs text-muted">
              <summary className="cursor-pointer">Show Markdown</summary>
              <pre className="mt-2 whitespace-pre-wrap">{page.text}</pre>
            </details>
          </div>
          <p className="text-muted [overflow-wrap:anywhere]">
            Create <bdi className="font-medium text-ink">{basenameOf(relativePath)}</bdi> on this
            canvas. Edit the steps, then pair this page with another note in Find a path.
          </p>
        </>
      )}
      {read.pending && <p role="status">Checking the links…</p>}
      {failure && (
        <p role="alert" className="text-danger">
          {failure}
        </p>
      )}
      <footer className="flex items-center justify-between">
        <SecondaryButton disabled={saving} onClick={close}>
          Back to Play
        </SecondaryButton>
        <PrimaryButton
          disabled={!page || !name.trim() || !!problem || busy}
          onClick={() => void create()}
        >
          {saving ? "Creating…" : "Create page"}
        </PrimaryButton>
      </footer>
    </Overlay>
  );
}
