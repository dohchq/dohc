// The app's page and sketch web views, a pool of each. One spare waits with its editor's script loaded and no page or
// sketch in it. The next to open takes it for good, and it unmounts with that page or sketch, so no web view ever shows
// two and nothing can pass from one file, workspace or account to another. PageEditors.tsx draws them; a page or sketch
// shows its own in a PortalHost.

export interface Editor {
  /** Never used twice in the app's life. It names the web view's React key and its place on the page. */
  readonly id: number;
  readonly uri: string;
  /** Its script runs, so it can be given a page. */
  readonly started: boolean;
}

/** What a page hears from the web view it took, until it releases it. */
export interface EditorOwner {
  message(raw: string): void;
  /** Its load failed, or its web process died. */
  lost(): void;
}

export interface TakenEditor {
  readonly id: number;
  /** It was the spare, which may have died unnoticed while the app was in the background. */
  readonly spare: boolean;
  /** Its script was already running when the page took it. */
  readonly started: boolean;
  injectJavaScript(script: string): void;
  /** The page has drawn, so the next spare no longer competes with it. */
  painted(): void;
  release(): void;
}

interface PoolState {
  readonly editors: readonly Editor[];
  /** No spare is waiting, and no page is still opening. */
  readonly wanted: boolean;
  /** A page or sketch has one. */
  readonly inUse: boolean;
}

let lastId = 0;

const kindOf = (raw: string): unknown => {
  try {
    return (JSON.parse(raw) as { kind?: unknown } | null)?.kind;
  } catch {
    return undefined;
  }
};

/** `onDemand`: a spare is kept only while a screen expects one to be used, and never beside a web view in use. */
export function createEditorPool({ onDemand = false } = {}) {
  const listeners = new Set<() => void>();
  const owners = new Map<number, EditorOwner>();
  const injectors = new Map<number, (script: string) => void>();
  // Taken and not yet drawn.
  const opening = new Set<number>();
  let editors: readonly Editor[] = [];
  // The last spare was lost: the next waits for a page to open or the app to return to the front, so a phone short of
  // memory isn't asked again and again.
  let resting = false;
  let expecting = 0;
  let state: PoolState = { editors, wanted: !onDemand, inUse: false };

  const spare = () => editors.find((editor) => !owners.has(editor.id));
  const changed = () => {
    const due = onDemand ? expecting > 0 && editors.length === 0 : !spare() && opening.size === 0;
    state = { editors, wanted: !resting && due, inUse: owners.size > 0 };
    for (const listener of listeners) listener();
  };
  const add = (uri: string) => {
    const editor: Editor = { id: ++lastId, uri, started: false };
    editors = [...editors, editor];
    return editor;
  };
  const remove = (id: number) => {
    owners.delete(id);
    opening.delete(id);
    editors = editors.filter((editor) => editor.id !== id);
    changed();
  };

  /** Drops the spare, at Sign out and when the account changes. */
  const discard = () => {
    const waiting = spare();
    if (waiting) remove(waiting.id);
  };

  return {
    state: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Loads the spare, unless one waits or a page is opening. */
    prepare(uri: string) {
      if (!state.wanted) return;
      add(uri);
      changed();
    },
    /** The app is back in front: a lost spare may load again. */
    resume() {
      if (!resting) return;
      resting = false;
      changed();
    },
    discard,
    /** A screen lists something this pool opens. Returns its end: with no such screen left, the spare goes. */
    expect() {
      expecting += 1;
      changed();
      return () => {
        expecting -= 1;
        changed();
        if (expecting === 0) discard();
      };
    },
    /** Gives a page its own web view: the spare, loaded or still loading, or a new one. */
    take(uri: string, owner: EditorOwner): TakenEditor {
      const waiting = spare();
      const { id, started } = waiting ?? add(uri);
      owners.set(id, owner);
      opening.add(id);
      resting = false;
      changed();
      return {
        id,
        spare: waiting !== undefined,
        started,
        injectJavaScript(script) {
          if (owners.get(id) === owner) injectors.get(id)?.(script);
        },
        painted() {
          if (opening.delete(id)) changed();
        },
        release() {
          if (owners.get(id) === owner) remove(id);
        },
      };
    },
    /** The mounted web view's way in. Returns its removal. */
    attach(id: number, inject: (script: string) => void) {
      injectors.set(id, inject);
      return () => void injectors.delete(id);
    },
    /** A message from a web view reaches the page that took it, and no other. */
    message(id: number, raw: string) {
      const editor = editors.find((each) => each.id === id);
      if (!editor) return;
      // Its HTML speaks first, before the script that takes a page has loaded (scripts/build-editor.mjs).
      if (!editor.started && kindOf(raw) === "started") {
        editors = editors.map((each) => (each.id === id ? { ...each, started: true } : each));
        changed();
      }
      owners.get(id)?.message(raw);
    },
    /** A web view failed to load, or its process died. A page decides for its own; a spare goes. */
    lost(id: number) {
      const owner = owners.get(id);
      if (owner) return owner.lost();
      if (!editors.some((editor) => editor.id === id)) return;
      resting = true;
      remove(id);
    },
  };
}

export type EditorPool = ReturnType<typeof createEditorPool>;

export const editorPool = createEditorPool();
export const sketchPool = createEditorPool({ onDemand: true });

/** The PortalHost name where a page or sketch shows its web view. */
export const editorHost = (id: number) => `web-editor-${id}`;
