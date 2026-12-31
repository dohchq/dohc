import { Check, MessageCircle, X } from "lucide-react";
import {
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import * as Y from "yjs";
import { exportPortableScene, type ElementSnapshot } from "@dohc/excalidraw-scene";
import { inkBounds, turnedBounds } from "@dohc/excalidraw-scene/canvas";
import { isWorkCard, type Layout } from "../../canvasLayout";
import { inkPath } from "../../canvasFolder";
import { addChatFiles } from "../workbench/chatAttachments";
import { hasBlockingModal } from "../modalFocus";
import { refuse } from "../reducedMotion";
import { useRequestSequence } from "../useRequestSequence";
import { useColorScheme } from "../useColorScheme";
import type { Retry } from "../ErrorBoundary";
import { pointExcalidrawAtAppFonts } from "../excalidrawFonts";
import { preloadableLazy } from "../preloadableLazy";
import { isPathTaken, isUnanswered } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { saveWaitingEngineDocs } from "../collab/engineDocLease";
import { CanvasVisible } from "../ui/CanvasTopLayer";
import { useEngineDoc } from "../collab/useEngineDoc";
import {
  notifyPendingEditorDraftSettled,
  registerPendingEditorDraft,
} from "../pendingEditorDrafts";
import { appendDrawingDraft } from "./CanvasRoom";
import type { DrawingEditorHandle, DrawingEditorProps } from "./DrawingEditor";
import type { Bounds, CameraLink, CanvasContext, Placement } from "./types";
import { inkScene, intersects, liveInk, type LiveInk } from "./canvasInk";
import { playEdges, type PlayEdge } from "./canvasPlayModel";
import {
  canvasMark,
  concealed,
  detached,
  followWidgets,
  pictureRuns,
  suggestionOf,
} from "./drawingScene";
import { useInkFiles, type InkFiles } from "./useInkFiles";
import "./ink.css";

export type InkProps = {
  ctx: CanvasContext;
  active: boolean;
  exists: boolean;
  canAsk: boolean;
  // Paper that stays dark in a light window.
  dark?: boolean;
  onReady: () => void;
  onEdges?: (edges: readonly PlayEdge[]) => void;
  close: () => void;
  // Whether marks are waiting for the drawing's first file, or images to be
  // stored. They are only here until then.
  onUnsaved: (unsaved: boolean) => void;
  cards: Layout["cards"];
};
type Props = InkProps & {
  placements: readonly Placement[];
  camera: CameraLink;
  boundsRef: RefObject<Bounds | undefined>;
  // Placements are on their way to where they were already drawn once.
  sliding?: boolean;
};
const LazyDrawingEditor = preloadableLazy<DrawingEditorProps>(() => {
  pointExcalidrawAtAppFonts();
  return import("./DrawingEditor").then((mod) => mod.default);
});
const loadRender = () => {
  pointExcalidrawAtAppFonts();
  return import("./drawingRender");
};
const empty = () => () => {};
const noScene = () => undefined;
const NONE: ElementSnapshot[] = [];
// Fit to canvas includes these, and the phone's drawing leaves them out.
const FRAMED = new Set(["frame", "image", "embeddable", "stickynote"]);

// The drawing reads only each widget's id, frame and whether its source opens.
function sameInkCards(a: readonly Placement[], b: readonly Placement[]) {
  return (
    a.length === b.length &&
    a.every((p, i) => {
      const q = b[i]!;
      return (
        p.id === q.id &&
        p.bounds.x === q.bounds.x &&
        p.bounds.y === q.bounds.y &&
        p.bounds.width === q.bounds.width &&
        p.bounds.height === q.bounds.height &&
        !p.source === !q.source
      );
    })
  );
}
// Retains the previous placements array while every widget's id, bounds and
// source presence are unchanged, so a canvas re-render doesn't redraw the drawing.
function useStableInkPlacements(placements: readonly Placement[]) {
  const stable = useRef(placements);
  if (stable.current !== placements && !sameInkCards(stable.current, placements))
    stable.current = placements;
  return stable.current;
}

// The editor can snap to any widget. Projecting existing marks only depends on
// the widgets they name, including ones that may return to the canvas later.
function useBoundPlacements(
  snapshots: readonly ElementSnapshot[],
  placements: readonly Placement[],
  folder: string,
) {
  const bound = useMemo(() => {
    const ids = new Set<string>();
    for (const e of snapshots) {
      const mark = canvasMark(e, folder);
      if (mark?.start) ids.add(mark.start.id);
      if (mark?.end) ids.add(mark.end.id);
    }
    return ids;
  }, [snapshots, folder]);
  const cards = useMemo(() => placements.filter((p) => bound.has(p.id)), [placements, bound]);
  return useStableInkPlacements(cards);
}

const sameElements = (a: readonly ElementSnapshot[], b: readonly ElementSnapshot[]) =>
  a === b || (a.length === b.length && a.every((e, i) => e === b[i]));
// Retains the previous array while it holds the same elements.
function useStableElements(elements: ElementSnapshot[]) {
  const stable = useRef(elements);
  if (!sameElements(stable.current, elements)) stable.current = elements;
  return stable.current;
}

type Shown = {
  elements: ElementSnapshot[];
  theme: string;
  files: InkFiles;
  runs: { marks: ElementSnapshot[]; svg: SVGSVGElement }[];
};
// Whether none of these marks is an image that has loaded since.
const sameFiles = (marks: readonly ElementSnapshot[], a: InkFiles, b: InkFiles) =>
  a === b ||
  marks.every((e) => e.type !== "image" || a[e.fileId as string] === b[e.fileId as string]);

// Shows these pictures in this order, leaving alone the ones already in place.
function place(box: HTMLElement, svgs: readonly SVGSVGElement[]) {
  const keep = new Set<Element>(svgs);
  for (const child of [...box.children]) if (!keep.has(child)) child.remove();
  svgs.forEach((svg, i) => {
    if (box.children[i] !== svg) box.insertBefore(svg, box.children[i] ?? null);
  });
}

// The drawing as a picture, which pans and zooms with the widgets. One render
// runs at a time, and only the newest drawing waits for it.
function Picture(props: {
  className: string;
  elements: ElementSnapshot[];
  folder: string;
  theme: "light" | "dark";
  files: InkFiles;
  // While held, the picture stays as it is.
  held?: boolean;
  onShown?(): void;
  onError(error: unknown): void;
}) {
  const { elements, folder, theme, files, held } = props;
  const box = useRef<HTMLDivElement>(null);
  const running = useRef(false);
  const shown = useRef<Shown>({ elements: NONE, theme, files, runs: [] });
  const draw = useEffectEvent(async () => {
    if (running.current || held) return;
    running.current = true;
    try {
      // Read what to draw again after each picture: the drawing may have moved on.
      for (;;) {
        const next = latest();
        if (!next || !box.current) break;
        const last = shown.current;
        if (
          last.elements !== next.elements ||
          last.theme !== next.theme ||
          last.files !== next.files
        ) {
          const old = last.theme === next.theme ? last.runs : [];
          const runs: Shown["runs"] = [];
          for (const marks of pictureRuns(next.elements, folder)) {
            const kept = old.find(
              (run) => sameElements(run.marks, marks) && sameFiles(marks, last.files, next.files),
            );
            runs.push(
              kept ?? {
                marks,
                svg: await (await loadRender()).drawingPicture(marks, next.theme, next.files),
              },
            );
          }
          if (!box.current) break;
          place(
            box.current,
            runs.map((run) => run.svg),
          );
          shown.current = { ...next, runs };
          continue;
        }
        break;
      }
      if (box.current) shownNow();
    } catch (error) {
      failed(error);
    } finally {
      running.current = false;
    }
  });
  const latest = useEffectEvent(() => (held ? null : { elements, theme, files }));
  const shownNow = useEffectEvent(() => {
    if (!held) props.onShown?.();
  });
  const failed = useEffectEvent((error: unknown) => props.onError(error));
  useLayoutEffect(() => {
    void draw();
  }, [elements, theme, files, held]);
  // A mark’s link opens from Draw, not from its picture.
  return <div ref={box} className={props.className} inert />;
}

export function CanvasInk(props: Props) {
  const { ctx, active, close, boundsRef, placements, cards, sliding, camera } = props;
  const { folder, workspaceId } = ctx;
  const path = inkPath(folder);
  const scheme = useColorScheme();
  const theme = props.dark ? "dark" : scheme;
  const [retryKey, retry] = useState(0);
  // The first marks, until the file made for them opens.
  const [first, setFirst] = useState<ElementSnapshot[]>();
  const [creation, setCreation] = useState<"idle" | "creating" | "created" | "opened" | "failed">(
    "idle",
  );
  // The list of files hears of a new drawing late, so only a drawing it has
  // shown can be gone. Then Draw starts another, and marks still here can be saved.
  const [listed, setListed] = useState(props.exists);
  if (listed !== props.exists) {
    setListed(props.exists);
    if (!props.exists && creation === "opened") {
      setCreation("idle");
      setFirst(undefined);
    } else if (!props.exists && creation === "created") setCreation("failed");
  }
  const exists = props.exists || creation === "created" || creation === "opened";
  const engine = useEngineDoc({
    workspaceId,
    path,
    kind: "scene",
    enabled: exists,
    retryKey,
    reopenKey: ctx.versionEpoch,
  });
  const session = useMemo(() => engine.doc && liveInk(engine.doc, folder), [engine.doc, folder]);
  // From here on it is a drawing like any other, and can close and open again.
  if (session && (creation === "created" || creation === "failed")) setCreation("opened");
  const scene = useSyncExternalStore(session?.subscribe ?? empty, session?.current ?? noScene);
  const snapshots = scene ?? ((creation !== "opened" && first) || NONE);
  const editorCards = useStableInkPlacements(placements);
  const inkCards = useBoundPlacements(snapshots, editorCards, folder);
  const elements = useMemo(
    () => followWidgets(snapshots, inkCards, folder),
    [snapshots, inkCards, folder],
  );
  const marks = useMemo(() => inkScene(snapshots, inkCards, folder), [snapshots, inkCards, folder]);
  // Moving a widget redraws its arrows without changing where they lead.
  const { onEdges } = props;
  const sent = useRef<readonly PlayEdge[]>([]);
  useLayoutEffect(() => {
    if (!onEdges || active) return;
    const next = playEdges(marks, snapshots);
    if (
      sent.current.length === next.length &&
      next.every(({ from, to, label }, i) => {
        const last = sent.current[i]!;
        return last.from === from && last.to === to && last.label === label;
      })
    )
      return;
    sent.current = next;
    onEdges(next);
  }, [onEdges, active, marks, snapshots]);
  useLayoutEffect(
    () => () => {
      if (!sent.current.length) return;
      sent.current = [];
      onEdges?.(sent.current);
    },
    [onEdges],
  );
  const images = useInkFiles(session, scene ?? NONE, engine.readArtifactAsset);
  const { readArtifactAsset, addImage, flushPendingLocalUpdates } = engine;
  const store = useMemo(
    () => ({ readArtifactAsset, addImage, flushPendingLocalUpdates }),
    [readArtifactAsset, addImage, flushPendingLocalUpdates],
  );
  const writable =
    !engine.changedOutside && (!exists || (engine.engineMayEdit && !!session && engine.available));
  // Marks drawn while the first file is being made wait in the editor.
  const making =
    creation === "creating" || (creation === "created" && !session && !engine.readOnlyReason);
  const unavailable = exists && !engine.opening && !engine.available && !engine.readOnlyReason;
  useLayoutEffect(() => {
    if (creation !== "created" || !unavailable || retryKey >= 4) return;
    const timer = window.setTimeout(() => retry((k) => k + 1), 250 * 2 ** retryKey);
    return () => window.clearTimeout(timer);
  }, [creation, unavailable, retryKey]);
  const creations = useRequestSequence([workspaceId, path, ctx.versionEpoch]);
  const closed = useRef(false);
  useLayoutEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);
  async function createDrawing(marks: ElementSnapshot[]) {
    const token = creations.next();
    setCreation("creating");
    const doc = new Y.Doc();
    try {
      liveInk(doc, folder).write(marks);
      await bridge().createWorkspaceFile({
        workspaceId,
        relativePath: path,
        initialText: exportPortableScene(doc),
        exclusive: true,
      });
      if (creations.isCurrent(token)) setCreation("created");
      return true;
    } catch (error) {
      // Once the canvas has closed, trying again can't help if it has another drawing.
      const replaced = closed.current && isPathTaken(error);
      if (replaced)
        ctx.report("The first marks weren’t saved. Their canvas has another drawing now.", error);
      else if (creations.isCurrent(token)) {
        setCreation("failed");
        ctx.report("Couldn’t save the first mark. Try again.", error);
      }
      return replaced;
    } finally {
      doc.destroy();
      if (creations.isCurrent(token)) ctx.refresh();
    }
  }
  // The one file being made, for everything added while it is. An image needs
  // the file before it can be a mark, so there may be no marks yet.
  const creating = useRef<Promise<boolean>>(undefined);
  async function firstMarks(marks: ElementSnapshot[], keep: boolean) {
    setFirst(marks);
    if (exists) return true;
    if (creating.current) return creating.current;
    if (!keep) {
      setCreation("idle");
      return false;
    }
    creating.current = createDrawing(marks);
    try {
      return await creating.current;
    } finally {
      creating.current = undefined;
    }
  }
  const [storing, setStoring] = useState(false);
  const unsaved = storing || (!!first && !session && creation !== "idle" && creation !== "opened");
  const saving = making && !(creation === "created" && unavailable && retryKey >= 4);
  const cantOpen = unsaved && exists && !session && !saving && !engine.opening;
  const tellUnsaved = useEffectEvent(props.onUnsaved);
  const saveFirst = useEffectEvent(async () => {
    if (first && !exists && !(await firstMarks(first, true)))
      throw Error("Couldn’t save the first marks.");
  });
  // An exit or a version change waits for what is only here, and stops if it
  // can't be saved. If the canvas closes with no file made, its marks still wait
  // for one.
  useLayoutEffect(() => {
    if (!unsaved) return;
    let waiting = true;
    const saved = Promise.withResolvers<void>();
    tellUnsaved(true);
    const unregister = registerPendingEditorDraft(
      () => waiting,
      async () => {
        if (cantOpen && !closed.current) throw Error("The first drawing couldn’t open.");
        await saveFirst();
        if (closed.current) waiting = false;
        else await saved.promise;
      },
      () => {},
    );
    return () => {
      tellUnsaved(false);
      waiting = closed.current;
      saved.resolve();
      unregister();
      if (!waiting) notifyPendingEditorDraftSettled();
    };
  }, [unsaved, cantOpen]);

  // The editor stays once Draw has opened, so undo survives Done. A different
  // document gets a new one.
  const [opened, setOpened] = useState(active);
  if (active && !opened) setOpened(true);
  const [editorFor, setEditorFor] = useState<{ session: LiveInk | null; key: number }>({
    session,
    key: 0,
  });
  if (session && editorFor.session !== session)
    setEditorFor({ session, key: editorFor.session ? editorFor.key + 1 : editorFor.key });
  // So does the drawing that follows a deleted one, before its first mark.
  else if (!exists && editorFor.session) setEditorFor({ session: null, key: editorFor.key + 1 });
  const editor = useRef<DrawingEditorHandle>(null);
  const [ready, setReady] = useState<number>();
  // Hold the editor's drawing on screen until the picture has caught up with it.
  const [editing, setEditing] = useState(false);
  if (active && ready === editorFor.key && !editing) setEditing(true);
  const [nearId, setNear] = useState<string>();
  const near = nearId && placements.find((p) => p.id === nearId)?.bounds;

  const surface = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  // Ink that mounts after a pan or zoom starts where the widgets already are.
  // The stage moves it from then on.
  useLayoutEffect(() => {
    const plane = surface.current
      ?.closest(".cv-stage")
      ?.querySelector<HTMLElement>(":scope > .cv-plane");
    if (plane && world.current) world.current.style.transform = plane.style.transform;
  }, []);
  const opening = useEffectEvent(props.onReady);
  useLayoutEffect(() => {
    // Fit to canvas frames where the drawing ends up, not where a slide has it.
    if (sliding) return;
    const framed = elements.filter((e) => !e.isDeleted && FRAMED.has(e.type as string));
    boundsRef.current = inkBounds([...marks.map((m) => m.box), ...framed.map(boundsOf)]);
  }, [boundsRef, marks, elements, sliding]);
  useLayoutEffect(
    () => () => {
      boundsRef.current = undefined;
    },
    [boundsRef],
  );
  useLayoutEffect(() => {
    if (session && !first && session.current().length) opening();
  }, [session, first]);
  const focusStage = () =>
    surface.current?.closest<HTMLElement>(".cv-stage")?.focus({ preventScroll: true });
  const wasActive = useRef(false);
  useEffect(() => {
    if (wasActive.current && !active) {
      editor.current?.flush();
      // Leaving Draw by its button or by Ask in Room leaves focus where it went.
      const focused = document.activeElement;
      if (!focused || focused === document.body || focused.closest(".cv-draw, .cv-ink-tools"))
        focusStage();
    }
    wasActive.current = active;
  }, [active]);
  // Draw can close before the new file opens. The editor delivers the remaining
  // marks in its layout effect as soon as the session arrives.
  // Leaving the canvas also saves suggestions reviewed without opening Draw.
  const visible = useContext(CanvasVisible);
  useEffect(() => {
    if (!session) return;
    if (!active && (opened || !visible)) void saveWaitingEngineDocs(workspaceId, [path]);
    // Settling removes the canvas without hiding it first. By this cleanup the
    // editor has flushed its stroke, but another widget can keep the file open.
    return () => {
      if (visible && closed.current) void saveWaitingEngineDocs(workspaceId, [path]);
    };
  }, [opened, active, visible, session, workspaceId, path]);

  const batch = useMemo(() => marks.find((m) => m.proposal)?.proposal, [marks]);
  const proposals = useMemo(
    () => (batch ? marks.filter((m) => m.proposal === batch) : []),
    [marks, batch],
  );
  const drawn = useStableElements(
    useMemo(
      () =>
        elements
          .filter((e) => e.isDeleted || !concealed(e, folder))
          .map((e) => (detached(e, inkCards, folder) ? loose(e) : e)),
      [elements, inkCards, folder],
    ),
  );
  const suggested = useStableElements(
    useMemo(
      () =>
        elements
          .filter((e) => !e.isDeleted && batch && suggestionOf(e, folder) === batch)
          .map(tentative),
      [elements, folder, batch],
    ),
  );
  const count = useMemo(() => drawn.filter((e) => !e.isDeleted).length, [drawn]);

  const tools = useRef<HTMLDivElement>(null);
  // The drawing covers the canvas, so its tools shake, or Add once they are gone.
  const refuseDrawing = () => (tools.current ? refuse(tools.current) : ctx.refuseAdd());
  function attempt(action: () => void) {
    try {
      action();
    } catch (error) {
      refuseDrawing();
      ctx.report("Couldn’t change the drawing.", error);
    }
  }
  const reviews = useRequestSequence([session, writable]);
  function review(keep: boolean) {
    if (!session || !writable) return;
    attempt(() => {
      const undo = session.review(proposals, placements, keep);
      const token = reviews.next();
      ctx.notice(keep ? "Kept the suggested marks." : "Dismissed the suggested marks.", () => {
        if (reviews.isCurrent(token)) attempt(undo);
        else {
          refuseDrawing();
          ctx.report("The drawing changed, so this can’t be undone here.");
        }
      });
    });
  }
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    const target = event.target;
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.isComposing ||
      hasBlockingModal() ||
      !(target instanceof Element) ||
      target.closest(".cv-draw, input, textarea, [contenteditable]")
    )
      return;
    const stage = surface.current?.closest(".cv-stage");
    const nowhere = target === document.body || target === stage;
    // The editor answers its own keys, and those pressed nowhere in particular.
    if (nowhere ? editing && writable : !stage?.contains(target)) return;
    event.preventDefault();
    close();
  });
  useLayoutEffect(() => {
    if (!active) return;
    const key = (event: KeyboardEvent) => onKey(event);
    // Before the canvas's own Escape, which leaves Focus mode.
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [active]);

  const [busy, setBusy] = useState(false);
  const request = useRequestSequence([session, active, props.canAsk, ctx.channel.id]);
  useLayoutEffect(() => setBusy(false), [session, active]);
  async function ask() {
    if (!props.canAsk || busy || !session) return;
    editor.current?.flush();
    const { ids: chosen, box } = editor.current?.selected() ?? {};
    const scene = followWidgets(session.current(), placements, folder).filter(
      (e) => !e.isDeleted && !concealed(e, folder),
    );
    const here = new Set(scene.map((e) => e.id));
    if ([...(chosen ?? [])].some((id) => !here.has(id))) {
      refuseDrawing();
      return ctx.report("An image you selected is still being saved. Try again in a moment.");
    }
    const picked = scene.filter(
      (e) =>
        chosen?.has(e.id) ||
        chosen?.has(e.containerId as string) ||
        chosen?.has(e.frameId as string),
    );
    // Without a selection, Ask in Room sends the whole drawing.
    const sending = picked.length ? picked : scene;
    if (!sending.length) return;
    const ids = new Set(sending.map((e) => e.id));
    const sent = inkScene(session.current(), placements, folder).filter((m) => ids.has(m.id));
    const boxes = new Map<string, Bounds>(sending.map((e) => [e.id, boundsOf(e)]));
    for (const m of sent) boxes.set(m.id, m.box);
    const binds = new Map(sent.map((m) => [m.id, m]));
    const token = request.next();
    setBusy(true);
    try {
      const nearby = cards.filter(
        (c) =>
          isWorkCard(c) &&
          c.reference !== "room" &&
          placements.some((p) => p.id === c.id && p.source) &&
          ((box && intersects(box, c.bounds)) ||
            sending.some((e) => {
              const bind = binds.get(e.id)?.bind;
              return (
                intersects(boxes.get(e.id)!, c.bounds) ||
                bind?.start?.id === c.id ||
                bind?.end?.id === c.id
              );
            })),
      );
      await engine.flushPendingLocalUpdates();
      if (!request.isCurrent(token)) return;
      const { selectionImage } = await loadRender();
      const bytes = await selectionImage(sending, [...boxes.values()], nearby, images.files);
      if (!request.isCurrent(token)) return;
      const attachment = await addChatFiles(bridge(), workspaceId, folder, [
        new File([bytes], "Selection.png", { type: "image/png" }),
      ]);
      if (!request.isCurrent(token)) return;
      const relativePath = attachment.paths[0];
      if (!relativePath) throw Error("The picture could not be attached.");
      const widgets = nearby.map(({ id, bounds, reference }, i) => ({
        number: i + 1,
        id,
        bounds,
        reference,
      }));
      const selection = sending.map((e) => {
        const mark = binds.get(e.id);
        const { x, y, width, height } = boxes.get(e.id)!;
        return {
          id: e.id,
          version: e.version,
          type: e.type,
          bounds: { x, y, width, height },
          ...(e.type === "arrow" ? { points: mark?.points } : {}),
          from: mark?.bind?.start?.id,
          to: mark?.bind?.end?.id,
        };
      });
      const details = folder + "/Selection-" + crypto.randomUUID().slice(0, 12) + ".json";
      await bridge().createWorkspaceFile({
        workspaceId,
        relativePath: details,
        exclusive: true,
        initialText: JSON.stringify({ drawing: path, widgets, selection }, null, 2),
      });
      if (!request.isCurrent(token)) return;
      ctx.refresh();
      if (appendDrawingDraft(ctx, [relativePath, details])) close();
      else refuseDrawing();
    } catch (error) {
      if (!request.isCurrent(token)) return;
      if (!isUnanswered(error)) refuseDrawing();
      ctx.report("Couldn’t prepare the drawing for Room.", error);
    } finally {
      if (request.isCurrent(token)) setBusy(false);
    }
  }

  const missing = !images.failures
    ? null
    : images.failures === 1
      ? "An image couldn’t load."
      : `${images.failures} images couldn’t load.`;
  const message = engine.changedOutside
    ? "The Sketch changed outside dohc. Reopen it to see the saved file."
    : saving
      ? "Saving the first mark…"
      : creation === "failed" && !exists
        ? "The first mark isn’t saved yet."
        : engine.opening
          ? "Opening drawing…"
          : !writable
            ? (engine.saveError ??
              engine.openRefusal ??
              (engine.deletedWhileEditing
                ? "The Sketch was moved or deleted."
                : "The Sketch couldn’t open for editing."))
            : (engine.saveError ??
              ("reason" in engine.saveState ? engine.saveState.reason : null) ??
              missing);
  function tryAgain() {
    if (message === missing) images.retry();
    else if (creation === "failed" && !exists && first) void firstMarks(first, true);
    else if (engine.retryReplacement) engine.retryReplacement();
    else retry((k) => k + 1);
  }
  function pictureFailed(error: unknown) {
    console.error("The canvas drawing could not be shown", error);
  }
  const editorError = (error: unknown) => {
    refuseDrawing();
    ctx.report("Couldn’t change the drawing.", error);
  };
  return (
    <>
      <div
        className="cv-ink-surface"
        ref={surface}
        role="img"
        aria-label="Canvas drawing"
        data-marks={count || undefined}
        data-suggested={proposals.length || undefined}
        data-editing={editing ? "" : undefined}
      >
        <div ref={world} className="cv-ink-world">
          <Picture
            className="cv-ink-marks"
            elements={drawn}
            folder={folder}
            theme={theme}
            files={images.files}
            held={editing && (active || making)}
            onShown={() => {
              if (!active) setEditing(false);
            }}
            onError={pictureFailed}
          />
          <Picture
            className="cv-ink-suggestions"
            elements={suggested}
            folder={folder}
            theme={theme}
            files={images.files}
            onError={pictureFailed}
          />
          {active && near && (
            <div
              className="cv-ink-near"
              style={{
                transform: `translate(${near.x}px, ${near.y}px)`,
                width: near.width,
                height: near.height,
              }}
            />
          )}
        </div>
      </div>
      {opened && (
        <div className="cv-draw-layer" data-shown={editing ? "" : undefined}>
          <LazyDrawingEditor
            key={editorFor.key}
            ref={editor}
            session={session}
            store={store}
            files={images.files}
            onFirst={firstMarks}
            folder={folder}
            placements={editorCards}
            camera={camera}
            theme={theme}
            active={active}
            writable={writable || making}
            onReady={() => setReady(editorFor.key)}
            onNear={setNear}
            onStoring={setStoring}
            onError={editorError}
            close={close}
          />
        </div>
      )}
      {(active || (!engine.opening && message) || proposals.length > 0) && (
        <div
          ref={tools}
          className="cv-ink-tools cv-glass"
          role="group"
          aria-label="Drawing"
          data-drawing={active ? "" : undefined}
        >
          {message && <span role="status">{message}</span>}
          {message && !engine.opening && !saving && (
            <button className="cv-btn" onClick={tryAgain}>
              Try again
            </button>
          )}
          {writable && session && proposals.length > 0 && (
            <>
              <span>Suggested marks · {proposals.length}</span>
              <button className="cv-btn" onClick={() => review(true)}>
                Keep
              </button>
              <button className="cv-btn" onClick={() => review(false)}>
                Dismiss
              </button>
            </>
          )}
          {active && writable && props.canAsk && (
            <button
              className="cv-btn"
              disabled={!count || busy || !!message}
              title="Add a picture of the selected marks, or the whole drawing, and widget outlines to a Room draft"
              onClick={() => void ask()}
            >
              <MessageCircle size={15} />
              {busy ? "Preparing…" : "Ask in Room"}
            </button>
          )}
          {active && (
            <button
              className="cv-icon"
              title="Done drawing"
              aria-label="Done drawing"
              onClick={close}
            >
              {writable ? <Check size={18} /> : <X size={17} />}
            </button>
          )}
        </div>
      )}
    </>
  );
}

// Stands in for a drawing that failed to show, where its messages go.
export function InkFailed(props: { active: boolean; close: () => void; retry: Retry }) {
  return (
    <div
      className="cv-ink-tools cv-glass"
      role="group"
      aria-label="Drawing"
      data-drawing={props.active ? "" : undefined}
    >
      <span role="alert">The drawing ran into a problem.</span>
      <button className="cv-btn" onClick={props.retry.run}>
        {props.retry.label}
      </button>
      {props.active && (
        <button
          className="cv-icon"
          title="Done drawing"
          aria-label="Done drawing"
          onClick={props.close}
        >
          <X size={17} />
        </button>
      )}
    </div>
  );
}

const boundsOf = (e: ElementSnapshot) => turnedBounds(e as unknown as Bounds, Number(e.angle ?? 0));

const looseCache = new WeakMap<ElementSnapshot, ElementSnapshot>();
// An arrow whose widget is gone shows dashed until someone moves its end. The
// saved arrow keeps its own style.
function loose(e: ElementSnapshot) {
  let shown = looseCache.get(e);
  if (!shown) looseCache.set(e, (shown = { ...e, strokeStyle: "dashed" }));
  return shown;
}
const tentativeCache = new WeakMap<ElementSnapshot, ElementSnapshot>();
function tentative(e: ElementSnapshot) {
  let shown = tentativeCache.get(e);
  if (!shown)
    tentativeCache.set(
      e,
      (shown = { ...e, strokeStyle: "dashed", opacity: Math.min(Number(e.opacity ?? 100), 75) }),
    );
  return shown;
}
