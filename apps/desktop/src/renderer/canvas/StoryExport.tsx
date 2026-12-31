import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { ArrowRight, Download, FileText, Image, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { dialogPanel, Overlay } from "../Overlay";
import { dirnameOf } from "../path";
import { IconButton, PrimaryButton, SecondaryButton } from "../ui/controls";
import { pageFileStem } from "../workbench/new-file-name";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { canvasFolderLabel } from "./canvasPages";
import type { PlayEdge } from "./canvasPlayModel";
import type { PortableStory } from "./portableStory";
import { checkStoryLength, prepareStory, verifyStoryFiles } from "./prepareStory";
import { canPack, type StoryFile } from "./storyFiles";
import { renderStory } from "./storyReader";
import { ownedPage } from "./timeLens";
import type { CanvasContext, Placement } from "./types";
import "./storyExport.css";

type Props = {
  ctx: CanvasContext;
  stops: readonly Placement[];
  edges: readonly PlayEdge[];
  close(): void;
};

export function StoryExport(props: Props) {
  const { ctx, stops, edges } = props;
  const files = stops.filter(canPack);
  // Replacing a stop or changing a route must never add something to a
  // reviewed copy. Restart selection if the live canvas changes under us.
  const key = JSON.stringify([
    ctx.workspaceId,
    ctx.versionEpoch,
    ctx.channel.id,
    ctx.title,
    files.map((f) => [f.id, f.reference, f.source.path, f.source.expectedObjectId]),
    edges,
  ]);
  return <Choose key={key} {...props} files={files} />;
}

function Choose({ ctx, stops, files, edges, close }: Props & { files: StoryFile[] }) {
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState(ctx.title);
  const intro = useId();
  const selected = files.filter((f) => chosen.has(f.id));
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    panel.current?.focus();
  }, [review]);
  return (
    <Overlay
      onClose={busy ? undefined : close}
      panelRef={panel}
      panelProps={{
        ...dialogPanel("Save playable copy"),
        "aria-describedby": intro,
        className: "cv-export dohc-elevated rounded-xl border border-line bg-bg text-ink",
      }}
    >
      <header>
        <div>
          <h2 className="font-serif">{review ? "Check what goes out" : "Save playable copy"}</h2>
          <p id={intro}>
            {review
              ? "Anyone with this file keeps a copy. Check the full text, including links and comments."
              : "Send one HTML file. A friend can play it offline and save an answer to send back."}
          </p>
        </div>
        <IconButton disabled={busy} aria-label="Close" onClick={close}>
          <X size={16} />
        </IconButton>
      </header>
      {review ? (
        <Review
          ctx={ctx}
          files={selected}
          title={title.trim()}
          edges={edges}
          busy={busy}
          setBusy={setBusy}
          back={() => setReview(false)}
          close={close}
        />
      ) : (
        <>
          <section>
            <label className="cv-export-title">
              Title in the file
              <input
                value={title}
                maxLength={200}
                onChange={(e) => setTitle(e.currentTarget.value)}
                dir="auto"
              />
            </label>
            <div className="cv-export-count">
              <span>
                {chosen.size} of {files.length} selected
              </span>
              <button
                type="button"
                onClick={() =>
                  setChosen(
                    chosen.size === files.length ? new Set() : new Set(files.map((f) => f.id)),
                  )
                }
              >
                {chosen.size === files.length ? "Clear selection" : "Select all"}
              </button>
            </div>
            {files.map(({ id, source: { path } }) => {
              const Icon = ownedPage(path) ? FileText : Image;
              const folder = dirnameOf(path);
              return (
                <label className="cv-export-row" key={id}>
                  <input
                    type="checkbox"
                    checked={chosen.has(id)}
                    onChange={(e) => {
                      const next = new Set(chosen);
                      if (e.currentTarget.checked) next.add(id);
                      else next.delete(id);
                      setChosen(next);
                    }}
                  />
                  <Icon size={16} aria-hidden />
                  <bdi>{fileDisplayName(path)}</bdi>
                  <small dir="auto">
                    {canvasFolderLabel(folder, ctx.canvasTitles) ?? (folder || "Home")}
                  </small>
                </label>
              );
            })}
            <p>
              Only the selected notes, still pictures and arrows between them travel with the file.
              {stops.length > files.length && " Other widgets stay here."} Links in notes appear as
              text.
            </p>
          </section>
          <footer>
            <SecondaryButton onClick={close}>Cancel</SecondaryButton>
            <PrimaryButton disabled={!chosen.size || !title.trim()} onClick={() => setReview(true)}>
              Review copy <ArrowRight size={16} />
            </PrimaryButton>
          </footer>
        </>
      )}
    </Overlay>
  );
}

function Review({
  ctx,
  files,
  edges,
  title,
  busy,
  setBusy,
  back,
  close,
}: Pick<Props, "ctx" | "edges" | "close"> & {
  title: string;
  files: StoryFile[];
  busy: boolean;
  setBusy(value: boolean): void;
  back(): void;
}) {
  const session = useWorkspaceSession();
  const attempt = useRef<AbortController | null>(null);
  const [error, setError] = useState<string>();
  useLayoutEffect(() => () => attempt.current?.abort(), [session]);
  const reading = useWorkspaceQuery(session, {
    key: ctx.channel.id,
    load: async (signal) => ({ ...(await prepareStory(ctx, files, edges, signal)), title }),
  });
  const access = useWorkspaceQuery(session, {
    key: ctx.channel.id,
    manual: true,
    load: async (signal) => {
      await verifyStoryFiles(ctx, files, signal);
      return true;
    },
  });
  // Only save the snapshot the person saw. Never re-read the actual
  // content on Save, even when a note was edited during the review.
  async function save(story: PortableStory) {
    if (attempt.current) return;
    attempt.current = new AbortController();
    const { signal } = attempt.current;
    setError(undefined);
    setBusy(true);
    try {
      const content = renderStory(story);
      checkStoryLength(content.length);
      await access.retry();
      if (signal.aborted) return;
      if (access.error || !access.value)
        throw access.error || new Error("Couldn’t confirm access. Check the files and try again.");
      const { path } = await bridge().exportDocumentFile({
        workspaceId: ctx.workspaceId,
        kind: "html",
        playable: {
          channelId: ctx.channel.id,
          folder: ctx.folder,
          paths: files.map(({ source }) => source.path),
        },
        content,
        suggestedName: pageFileStem(story.title, bridge().platform),
      });
      if (!signal.aborted && path) {
        ctx.notice("Playable copy saved. Open it in a browser to try it.");
        close();
      }
    } catch (cause) {
      if (!signal.aborted) setError(ipcErrorMessage(cause, "Could not save this copy."));
    } finally {
      if (!signal.aborted) {
        attempt.current = null;
        setBusy(false);
      }
    }
  }
  const story = reading.value;
  return (
    <>
      <section>
        {reading.error ? (
          <p role="alert" className="text-danger">
            {ipcErrorMessage(reading.error, "Couldn’t prepare the copy.")}
          </p>
        ) : !story ? (
          <p role="status">
            Preparing {files.length === 1 ? "one file" : files.length + " files"}…
          </p>
        ) : (
          <>
            <h3 dir="auto">{story.title}</h3>
            {story.stops.some(
              ({ body }) => body.kind !== "image" && /!\[|<img\b/i.test(body.markdown),
            ) && (
              <p role="note">
                Pictures inside notes stay behind. Their links are included as text. To send a
                picture, place it on the canvas and select it separately.
              </p>
            )}
            {story.stops.map(({ title, body, exits }, i) => (
              <article key={files[i]!.id}>
                <h4>
                  {i + 1} · <bdi>{title}</bdi> {i === story.start && <small>Start here</small>}
                </h4>
                {body.kind === "image" ? (
                  <img src={body.url} alt={title} />
                ) : (
                  <pre dir="auto">{body.markdown}</pre>
                )}
                {exits.map(({ to, label }) => (
                  <p key={to}>
                    <bdi>{label}</bdi> → {to + 1} · <bdi>{story.stops[to]!.title}</bdi>
                  </p>
                ))}
              </article>
            ))}
          </>
        )}
      </section>
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      <footer>
        <SecondaryButton disabled={busy} onClick={back}>
          Back
        </SecondaryButton>
        <PrimaryButton disabled={!story || busy} onClick={() => story && void save(story)}>
          <Download size={16} /> {busy ? "Saving…" : "Save HTML file"}
        </PrimaryButton>
      </footer>
    </>
  );
}
