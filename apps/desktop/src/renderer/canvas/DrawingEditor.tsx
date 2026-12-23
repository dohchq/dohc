import { CaptureUpdateAction, Excalidraw, restoreElements } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import "../excalidrawTheme.css";
import {
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type Ref,
} from "react";
import { flushSync } from "react-dom";
import type {
  AppState,
  BinaryFileData,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";
import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import {
  createSketchImages,
  type SketchImages,
  type SketchImageStore,
} from "../collab/sketchImages";
import { openLinkExternally } from "../linkActivation";
import { hasBlockingModal } from "../modalFocus";
import { snap, type LiveInk } from "./canvasInk";
import { ArrowEnds, byIndex, concealed, followWidgets, revision } from "./drawingScene";
import type { Bounds, CameraLink, Placement } from "./types";
import type { InkFiles } from "./useInkFiles";

type Waits = (element: Readonly<Record<string, unknown>>) => boolean;
type SceneElement = ReturnType<ExcalidrawImperativeAPI["getSceneElementsIncludingDeleted"]>[number];

export type DrawingEditorHandle = {
  // Saves everything drawn so far that the drawing doesn't have yet.
  flush(): void;
  // The selected marks, and the box drawn around them if that is what selected them.
  selected(): { ids: ReadonlySet<string>; box?: Bounds };
};

export type DrawingEditorProps = {
  ref?: Ref<DrawingEditorHandle>;
  // Without a session, the canvas has no drawing yet. The first marks go to onFirst.
  session: LiveInk | null;
  // Makes the drawing's file if there is something to keep in it, and answers
  // whether it could.
  onFirst(elements: ElementSnapshot[], keep: boolean): Promise<boolean>;
  // Where the drawing keeps its images, and the ones it has loaded.
  store: SketchImageStore;
  files: InkFiles;
  folder: string;
  placements: readonly Placement[];
  camera: CameraLink;
  theme: "light" | "dark";
  active: boolean;
  writable: boolean;
  onReady(): void;
  // The widget an arrow being drawn would attach to.
  onNear(id: string | undefined): void;
  // Whether an image is still being stored. Until then it is only in this editor.
  onStoring(storing: boolean): void;
  onError(error: unknown): void;
  close(): void;
};

const ATTACH_PX = 14;
const plain = <T,>(value: T) => JSON.parse(JSON.stringify(value)) as T;

// While someone is drawing, typing or dragging, their marks aren't in the undo
// history yet. Changes from elsewhere wait for them to finish.
const busy = (s: AppState) =>
  !!(
    s.newElement ||
    s.multiElement ||
    s.resizingElement ||
    s.isResizing ||
    s.isRotating ||
    s.selectedElementsAreBeingDragged ||
    s.selectedLinearElement?.isDragging ||
    s.editingTextElement ||
    s.isCropping
  );

// Whether Escape still has something to cancel, close or deselect in the editor.
const occupied = (s: AppState) =>
  busy(s) ||
  s.activeTool.type !== s.preferredSelectionTool.type ||
  Object.keys(s.selectedElementIds).length > 0 ||
  !!(
    s.selectedLinearElement?.isEditing ||
    s.editingGroupId ||
    s.croppingElementId ||
    s.contextMenu ||
    s.openMenu ||
    s.openPopup ||
    s.openDialog ||
    s.openSidebar ||
    s.errorMessage ||
    s.showHyperlinkPopup
  );

const writing = (target: EventTarget) =>
  target instanceof HTMLElement && target.matches("input, textarea, [contenteditable]");

// Excalidraw over the canvas stage. It holds the drawing for as long as the
// canvas is open, so undo survives leaving and returning to Draw.
export default function DrawingEditor(props: DrawingEditorProps) {
  const { session, folder, placements, camera, theme, active, writable } = props;
  const wrapper = useRef<HTMLDivElement>(null);
  const [editor, setEditor] = useState<ExcalidrawImperativeAPI | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const images = useMemo<SketchImages | null>(
    () =>
      session && editor
        ? createSketchImages({
            scene: {
              doc: session.doc,
              current: session.scene,
              addAsset: session.addAsset,
              apply({ elements, waits }) {
                write(elements as readonly SceneElement[], waits);
                return { changed: true };
              },
            },
            origin: null,
            getApi: () => (editor.isDestroyed ? null : editor),
            store: () => latest.current.store,
            canEdit: () => latest.current.writable,
          })
        : null,
    [session, editor],
  );
  // What the saved drawing already holds of each element, or never needs to.
  const [saved] = useState(() => new Map<string, string>());
  const [ends] = useState(() => new ArrowEnds());
  // The element as last given to the editor. An arrow that followed its widget
  // changes here without a new revision.
  const [given] = useState(() => new Map<string, ElementSnapshot>());
  const waiting = useRef(false);
  const queued = useRef(false);

  // Give the editor what changed in the drawing, or around it, since last time.
  const pull = useEffectEvent(() => {
    queued.current = false;
    if (!editor || editor.isDestroyed || !session) return;
    if (busy(editor.getAppState())) {
      waiting.current = true;
      return;
    }
    waiting.current = false;
    const local = editor.getSceneElementsIncludingDeleted();
    const have = new Map(local.map((e) => [e.id as string, e]));
    const news: ElementSnapshot[] = [];
    for (const e of followWidgets(session.current(), placements, folder)) {
      const mine = have.get(e.id);
      const hide = concealed(e, folder);
      if (!mine && (hide || e.isDeleted)) continue;
      if (mine) {
        if (given.get(e.id) === e) continue;
        // Putting marks in order can give one a newer revision here, with nothing
        // of its own to keep.
        const newer =
          saved.get(e.id) !== revision(mine) &&
          (mine.version > e.version ||
            (mine.version === e.version && mine.versionNonce < e.versionNonce));
        if (newer) continue;
      }
      given.set(e.id, e);
      // Its own mark, back from being saved.
      if (mine && revision(mine) === revision(e) && samePlace(mine, e)) continue;
      news.push(hide ? { ...e, isDeleted: true } : e);
    }
    if (!news.length) return;
    // Excalidraw edits elements in place, so it gets its own copies, brought up
    // to its current format.
    const restored = restoreElements(plain(news) as unknown as SceneElement[], local);
    for (const e of restored) have.set(e.id, e);
    const next = [...have.values()].sort(byIndex);
    // Putting marks in order can renumber some. That alone is no edit to save.
    const settled = new Set(
      next.filter((e) => saved.get(e.id) === revision(e)).map((e) => e.id as string),
    );
    for (const e of restored) settled.add(e.id);
    editor.updateScene({ elements: next, captureUpdate: CaptureUpdateAction.NEVER });
    for (const e of editor.getSceneElementsIncludingDeleted())
      if (settled.has(e.id)) saved.set(e.id, revision(e));
    for (const e of news) ends.remember(e, folder);
  });
  // A hidden editor catches up when Draw opens.
  const pullSoon = useEffectEvent(() => {
    if (queued.current || !active) return;
    queued.current = true;
    queueMicrotask(pull);
  });

  const toSave = (elements: readonly SceneElement[], waits?: Waits) => {
    const radius = ATTACH_PX / camera.get().zoom;
    const written: ElementSnapshot[] = [];
    for (const raw of elements) {
      if (saved.get(raw.id) === revision(raw)) continue;
      // Text being typed is saved once it has words, and an image once its file is.
      if (raw.type === "text" && !raw.isDeleted && !raw.text) continue;
      if (raw.type === "image" && !session?.element(raw.id) && (!waits || waits(raw))) continue;
      const e = ends.attach(plain(raw) as unknown as ElementSnapshot, placements, folder, radius);
      ends.remember(e, folder);
      written.push(e);
    }
    return written;
  };
  // The marks so far, for the file being made. An attached arrow is a newer
  // revision of the one drawn, and the editor goes on from that one.
  function begin(adding = false) {
    const live = (editor?.getSceneElements() ?? []) as readonly SceneElement[];
    const first = toSave(live);
    const made = new Map(first.map((e) => [e.id, e]));
    queueMicrotask(() => {
      if (!editor || editor.isDestroyed) return;
      const all = editor.getSceneElementsIncludingDeleted();
      const next = all.map((e) => {
        const attached = made.get(e.id);
        return attached && attached.version > e.version
          ? (plain(attached) as unknown as SceneElement)
          : e;
      });
      if (next.some((e, i) => e !== all[i]))
        editor.updateScene({ elements: next, captureUpdate: CaptureUpdateAction.NEVER });
    });
    // A pasted image is stored once the file is there.
    const pasted = live.some((e) => e.type === "image" && e.fileId);
    return props.onFirst(first, adding || pasted || first.length > 0);
  }
  const save = useEffectEvent(() => {
    if (!editor || !writable) return;
    try {
      if (!session) {
        void begin();
        return;
      }
      images?.apply({
        // All of them, because images still being stored are among them.
        elements: editor.getSceneElementsIncludingDeleted(),
        appState: {},
        files: editor.getFiles(),
      });
    } catch (error) {
      props.onError(error);
    }
  });
  const write = useEffectEvent((marks: readonly SceneElement[], waits?: Waits) => {
    const written = toSave(marks, waits);
    if (!session || !written.length) return;
    session.write(written);
    const ids = new Set(written.map((e) => e.id));
    for (const raw of marks) if (ids.has(raw.id)) saved.set(raw.id, revision(raw));
    pullSoon();
    tellStoring();
  });
  const adding = useRef(0);
  const told = useRef(false);
  const size = useRef({ width: 0, height: 0 });
  const tellStoring = useEffectEvent(() => {
    if (!editor || editor.isDestroyed) return;
    const storing =
      adding.current > 0 ||
      editor
        .getSceneElements()
        .some((e) => e.type === "image" && !saved.has(e.id) && !session?.element(e.id));
    if (storing !== told.current) props.onStoring((told.current = storing));
  });
  useLayoutEffect(() => () => props.onStoring(false), []);
  const flush = useEffectEvent(() => {
    if (editor && !editor.isDestroyed) save();
  });

  // An image added to an empty canvas waits for the drawing's file.
  const awaiting = useRef<((images: SketchImages) => void)[]>([]);
  useLayoutEffect(() => {
    if (!images) return;
    const stop = images.connect();
    for (const ready of awaiting.current.splice(0)) ready(images);
    return stop;
  }, [images]);
  async function addImage(file: File) {
    adding.current += 1;
    tellStoring();
    try {
      if (images) return await images.generateIdForFile(file);
      const ready = new Promise<SketchImages>((resolve) => awaiting.current.push(resolve));
      if (!(await begin(true))) throw Error("dohc could not add this image. Try again.");
      return await (await ready).generateIdForFile(file);
    } finally {
      // Excalidraw's own mark for the image stands for it from here.
      adding.current -= 1;
      tellStoring();
    }
  }
  useEffect(() => {
    editor?.addFiles(Object.values(props.files) as BinaryFileData[]);
  }, [editor, props.files]);

  // Anything drawn before the drawing opened is saved once it has.
  useLayoutEffect(() => {
    if (!editor || !session) return;
    // Subscribed first, so nothing written in between is missed.
    const stop = session.subscribe(() => pullSoon());
    pull();
    flush();
    return stop;
  }, [editor, session]);
  useLayoutEffect(() => {
    if (active) pull();
  }, [placements, folder, active]);
  useLayoutEffect(() => {
    if (writable) flush();
  }, [writable]);
  useLayoutEffect(() => () => flush(), []);
  useImperativeHandle(props.ref, () => ({
    flush: () => flush(),
    selected() {
      const all = editor?.getAppState().selectedElementIds ?? {};
      const ids = new Set(
        (editor?.getSceneElements() ?? []).filter((e) => all[e.id]).map((e) => e.id as string),
      );
      return { ids, box: ids.size ? marquee.current : undefined };
    },
  }));

  // The stage owns the camera. While the editor is hidden it stays where it was.
  const [opened] = useState(() => viewOf(camera.get()));
  const sent = useRef(opened);
  const showCamera = useEffectEvent(() => {
    if (!editor || editor.isDestroyed) return;
    const next = viewOf(camera.get());
    const now = editor.getAppState();
    sent.current = next;
    if (sameView(next, { ...now, zoom: now.zoom.value })) return;
    editor.updateScene({
      appState: {
        scrollX: next.scrollX,
        scrollY: next.scrollY,
        zoom: { value: next.zoom } as AppState["zoom"],
      },
    });
  });
  useLayoutEffect(() => {
    if (!editor || !active) return;
    showCamera();
    let pending = false;
    return camera.subscribe(() => {
      if (pending) return;
      pending = true;
      // Before this frame is painted, so marks and widgets move together.
      queueMicrotask(() => {
        pending = false;
        flushSync(showCamera);
      });
    });
  }, [editor, active, camera]);

  const container = () => wrapper.current?.querySelector<HTMLElement>(".excalidraw");
  const start = useEffectEvent(() => {
    if (!editor) return;
    editor.setActiveTool({ type: "freedraw" });
    container()?.focus({ preventScroll: true });
  });
  const enabled = active && writable;
  // Each time Draw opens. The drawing can turn read-only and back while it is open.
  const started = useRef(false);
  useEffect(() => {
    if (!active) started.current = false;
    else if (editor && enabled && !started.current) {
      started.current = true;
      start();
    }
  }, [editor, active, enabled]);
  // Closing a menu, or pressing a canvas button, leaves the keyboard outside the
  // editor. Its keys still draw, undo and leave.
  const strayKey = useEffectEvent((event: globalThis.KeyboardEvent) => {
    const { target } = event;
    const nowhere =
      target === document.body ||
      (target instanceof Element && target === wrapper.current?.closest(".cv-stage"));
    const onButton =
      target instanceof Element &&
      !!target.closest(".cv-zoom button, .cv-focus-toggle, .cv-ink-tools button") &&
      !["Enter", " ", "Tab"].includes(event.key);
    const root = container();
    if (!root || event.isComposing || event.defaultPrevented || !(nowhere || onButton)) return;
    if (hasBlockingModal()) return;
    event.stopImmediatePropagation();
    root.focus({ preventScroll: true });
    if (!root.dispatchEvent(new globalThis.KeyboardEvent("keydown", event))) event.preventDefault();
  });
  useEffect(() => {
    if (!editor || !enabled) return;
    const key = (event: globalThis.KeyboardEvent) => strayKey(event);
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [editor, enabled]);
  useEffect(() => {
    if (!enabled) props.onNear(undefined);
  }, [enabled, props.onNear]);

  const linkless = () => {
    const ids = editor?.getAppState().selectedElementIds ?? {};
    return !editor?.getSceneElements().some((e) => ids[e.id]);
  };
  // The box someone just selected with, until they press the canvas again.
  const marquee = useRef<Bounds>(undefined);
  // Whether the editor had something to cancel when Escape went down.
  const held = useRef(false);
  function keyCapture(event: KeyboardEvent) {
    const mod = event.ctrlKey || event.metaKey;
    const letter = event.key.toLowerCase();
    if (event.key === "Escape") {
      held.current = !!editor && occupied(editor.getAppState());
      // An error leaves the keyboard here, where Excalidraw wouldn't close it.
      if (editor?.getAppState().errorMessage)
        editor.updateScene({ appState: { errorMessage: null } });
    }
    // Sticky notes are left out, and so is the palette Ctrl+P points at.
    else if (!mod && !event.altKey && letter === "n" && !writing(event.target))
      event.stopPropagation();
    // Saving, opening and exporting are the canvas's own.
    else if (
      mod &&
      (letter === "p" || letter === "s" || letter === "o" || (letter === "e" && event.shiftKey))
    ) {
      event.preventDefault();
      event.stopPropagation();
    }
    // Without one mark to link, Ctrl+K is the canvas's own search.
    else if (mod && letter === "k" && !event.shiftKey && !event.altKey && linkless()) {
      event.preventDefault();
      event.stopPropagation();
      document.documentElement.dispatchEvent(
        new globalThis.KeyboardEvent("keydown", event.nativeEvent),
      );
    }
  }
  function key(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    // Never the canvas's own Escape, which leaves Focus mode.
    event.preventDefault();
    event.stopPropagation();
    if (!held.current && !event.repeat) props.close();
  }

  // Excalidraw doesn't say when moving marks with the arrow keys is complete.
  function keyUp(event: KeyboardEvent) {
    if (event.key.startsWith("Arrow") && !writing(event.target)) flush();
  }

  function trackNear(state: AppState) {
    const arrow = state.newElement ?? state.multiElement;
    if (arrow?.type !== "arrow" || arrow.endBinding || !arrow.points.length)
      return props.onNear(undefined);
    if ("elbowed" in arrow && arrow.elbowed) return props.onNear(undefined);
    const [x, y] = arrow.points.at(-1)!;
    const at = { x: arrow.x + x, y: arrow.y + y };
    props.onNear(snap(at, placements, ATTACH_PX / state.zoom.value)?.id);
  }

  const [initial] = useState(() => ({
    elements: [],
    appState: {
      viewBackgroundColor: "transparent",
      ...opened,
      zoom: { value: opened.zoom } as AppState["zoom"],
    },
  }));
  return (
    <div
      ref={wrapper}
      className="cv-draw"
      data-theme={theme}
      data-on={enabled ? "" : undefined}
      onKeyDownCapture={keyCapture}
      onKeyDown={key}
      onKeyUp={keyUp}
    >
      <Excalidraw
        initialData={initial}
        onInitialize={(api) => {
          setEditor(api);
          props.onReady();
        }}
        theme={theme}
        interaction={enabled}
        ui={enabled ? { disabled: { minimap: true } } : false}
        viewModeEnabled={false}
        zenModeEnabled={false}
        gridModeEnabled={false}
        aiEnabled={false}
        validateEmbeddable={false}
        detectScroll={false}
        UIOptions={{
          canvasActions: {
            changeViewBackgroundColor: false,
            clearCanvas: false,
            export: false,
            loadScene: false,
            saveToActiveFile: false,
            toggleTheme: false,
          },
        }}
        generateIdForFile={addImage}
        onLinkOpen={(element, event) => {
          event.preventDefault();
          // The audited bridge allowlists exactly http(s) and mailto.
          if (element.link && /^(?:https?:\/\/|mailto:)/iu.test(element.link))
            void openLinkExternally(element.link);
        }}
        // Every mark pasted, dropped or copied comes through here. A web frame
        // would run on the canvas.
        onDuplicate={(next) => next.filter((e) => e.type !== "iframe" && e.type !== "magicframe")}
        onPointerDown={() => {
          marquee.current = undefined;
        }}
        onPointerUp={(_, { boxSelection, origin, lastCoords }) => {
          if (boxSelection.hasOccurred)
            marquee.current = {
              x: Math.min(origin.x, lastCoords.x),
              y: Math.min(origin.y, lastCoords.y),
              width: Math.abs(origin.x - lastCoords.x),
              height: Math.abs(origin.y - lastCoords.y),
            };
        }}
        onIncrement={(increment) => {
          if (increment.type === "durable") save();
        }}
        onChange={(_, state) => {
          // Clearing the drawing, or opening an exported picture, brings its own
          // background, which would cover the widgets.
          if (state.viewBackgroundColor !== "transparent")
            editor?.updateScene({ appState: { viewBackgroundColor: "transparent" } });
          trackNear(state);
          tellStoring();
          // Excalidraw sizes a new image from its own height, and removes one it
          // makes too small to see. On a canvas someone has left, that is all of them.
          const { width, height } = state;
          if (height) size.current = { width, height };
          else if (told.current && size.current.height)
            editor?.updateScene({ appState: size.current });
          if (waiting.current && !busy(state)) pullSoon();
        }}
        onScrollChange={(scrollX, scrollY, zoom) => {
          if (!active || sameView(sent.current, { scrollX, scrollY, zoom: zoom.value })) return;
          camera.follow({ x: scrollX * zoom.value, y: scrollY * zoom.value, zoom: zoom.value });
        }}
      />
    </div>
  );
}

const samePlace = (a: SceneElement, b: ElementSnapshot) =>
  a.x === b.x &&
  a.y === b.y &&
  (!("points" in a) || JSON.stringify(a.points) === JSON.stringify(b.points));

type View = { scrollX: number; scrollY: number; zoom: number };
const viewOf = ({ x, y, zoom }: { x: number; y: number; zoom: number }): View => ({
  scrollX: x / zoom,
  scrollY: y / zoom,
  zoom,
});
const sameView = (a: View, b: View) =>
  Math.abs(a.scrollX - b.scrollX) < 1e-3 &&
  Math.abs(a.scrollY - b.scrollY) < 1e-3 &&
  Math.abs(a.zoom - b.zoom) < 1e-6;
