import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { ArrowRight, Download, FileText, Image, Sunset, X } from "lucide-react";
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
import { fileDetails } from "./fileScope";
import { LastLight, type LightCut } from "./LastLight";
import { lastLightCopy } from "./lastLightModel";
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
  fromSelection?: boolean;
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
  // Apply the canvas selection once. A changed route must not put a file
  // the author unchecked back into the copy on remount.
  const [selection, setSelection] = useState(() => ({
    key,
    ids: new Set(props.fromSelection ? files.map((f) => f.id) : []),
  }));
  if (selection.key !== key) setSelection({ key, ids: new Set() });
  return (
    <Choose
      key={key}
      {...props}
      files={files}
      chosen={selection.ids}
      setChosen={(ids) => setSelection({ key, ids })}
    />
  );
}

const steps = {
  files: {
    title: "Save playable copy",
    intro: "Send one HTML file. A friend can play it offline and save an answer to send back.",
  },
  light: {
    title: "Arrange and trim",
    intro: "Draw the order your reader will see. Canvas arrows stay behind.",
  },
  review: {
    title: "Check what goes out",
    intro: "Anyone with this file keeps a copy. Check the full text, including links and comments.",
  },
};
type Step = keyof typeof steps;

function Choose({
  ctx,
  stops,
  files,
  edges,
  chosen,
  setChosen,
  close,
}: Props & { files: StoryFile[]; chosen: Set<string>; setChosen(ids: Set<string>): void }) {
  const [step, setStep] = useState<Step>("files");
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState(ctx.title);
  // When the author goes back for another file, retain only the order
  // of selected cards. Returning to the editor prepares fresh snapshots.
  const [path, setPath] = useState<string[]>([]);
  const intro = useId();
  const hint = useId();
  const selected = files.filter((f) => chosen.has(f.id));
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    panel.current?.focus();
  }, [step]);
  return (
    <Overlay
      onClose={busy ? undefined : close}
      panelRef={panel}
      panelProps={{
        ...dialogPanel("Save playable copy"),
        "aria-describedby": intro,
        className:
          "cv-export dohc-elevated rounded-xl border border-line bg-bg text-ink" +
          (step === "light" ? " cv-light-editor" : ""),
      }}
    >
      <header>
        <div>
          <h2 className="font-serif">{steps[step].title}</h2>
          <p id={intro}>{steps[step].intro}</p>
        </div>
        <IconButton disabled={busy} aria-label="Close" onClick={close}>
          <X size={16} />
        </IconButton>
      </header>
      {step !== "files" ? (
        <Review
          ctx={ctx}
          files={selected}
          title={title.trim()}
          edges={edges}
          busy={busy}
          setBusy={setBusy}
          editing={step === "light"}
          path={path}
          rememberPath={setPath}
          setStep={setStep}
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
            {files.length > 1 && (
              <button
                type="button"
                className="cv-light-entry"
                aria-label="Arrange and trim"
                aria-describedby={hint}
                disabled={selected.length < 2 || !title.trim()}
                onClick={() => setStep("light")}
              >
                <Sunset size={20} aria-hidden />
                <strong>Arrange and trim</strong>
                <span id={hint}>
                  {!title.trim()
                    ? "Give your copy a title"
                    : selected.length < 2
                      ? "Select at least two files to draw a path"
                      : path.some((id) => chosen.has(id))
                        ? "Continue drawing your path"
                        : `Draw through ${selected.length} previews and choose the ending`}
                </span>
                <ArrowRight size={15} aria-hidden />
              </button>
            )}
            <div className="cv-export-count">
              <span>
                {chosen.size} of {files.length} selected
              </span>
              <button
                type="button"
                onClick={() => {
                  if (chosen.size === files.length) setPath([]);
                  setChosen(
                    chosen.size === files.length ? new Set() : new Set(files.map((f) => f.id)),
                  );
                }}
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
                      else {
                        next.delete(id);
                        setPath((previous) => previous.filter((stop) => stop !== id));
                      }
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
            <PrimaryButton
              disabled={!chosen.size || !title.trim()}
              onClick={() => setStep(path.length ? "light" : "review")}
            >
              {path.length ? "Continue path" : "Review copy"} <ArrowRight size={16} />
            </PrimaryButton>
          </footer>
        </>
      )}
    </Overlay>
  );
}

function Review({
  ctx,
  files: sources,
  edges,
  title,
  busy,
  setBusy,
  editing,
  path,
  rememberPath,
  setStep,
  close,
}: Pick<Props, "ctx" | "edges" | "close"> & {
  title: string;
  files: StoryFile[];
  busy: boolean;
  setBusy(value: boolean): void;
  editing: boolean;
  path: string[];
  rememberPath(ids: string[]): void;
  setStep(step: Step): void;
}) {
  const session = useWorkspaceSession();
  const attempt = useRef<AbortController | null>(null);
  const [error, setError] = useState<string>();
  const [cut, setCut] = useState<LightCut>();
  useLayoutEffect(() => () => attempt.current?.abort(), [session]);
  // Keep this read mounted across Last Light and review. Editing the path
  // changes only which prepared snapshots and file references survive.
  const reading = useWorkspaceQuery(session, {
    key: ctx.channel.id,
    load: async (signal) => ({ ...(await prepareStory(ctx, sources, edges, signal)), title }),
  });
  const { story, files } =
    reading.value && cut
      ? lastLightCopy(reading.value, sources, cut.order.slice(0, cut.end))
      : { story: reading.value, files: sources };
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
  if (editing && reading.value) {
    const positions = new Map(sources.map(({ id }, index) => [id, index]));
    // Folder names help the author tell drafts apart. Never put them in
    // the snapshots used for review and export.
    const details = fileDetails(
      sources.map(({ source }) => source.path),
      ctx.canvasTitles,
    );
    const stops = reading.value.stops.map((stop, i) => {
      const detail = details.get(sources[i]!.source.path);
      return detail ? { ...stop, title: stop.title + " · " + detail } : stop;
    });
    return (
      <LastLight
        story={{ ...reading.value, stops }}
        initial={
          cut ?? {
            order: path.map((id) => positions.get(id)!).filter((i) => i !== undefined),
            end: 0,
          }
        }
        back={(draft) => {
          rememberPath(draft.order.map((i) => sources[i]!.id));
          setStep("files");
        }}
        review={(next) => {
          setCut(next);
          setStep("review");
        }}
      />
    );
  }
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
        <SecondaryButton
          disabled={busy}
          onClick={() => {
            setError(undefined);
            setStep(cut ? "light" : "files");
          }}
        >
          Back
        </SecondaryButton>
        {!editing && (
          <PrimaryButton disabled={!story || busy} onClick={() => story && void save(story)}>
            <Download size={16} /> {busy ? "Saving…" : "Save HTML file"}
          </PrimaryButton>
        )}
      </footer>
    </>
  );
}
