import type { RefObject } from "react";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { HOVER_INTENT_MS } from "../reducedMotion";
import { relativeTime } from "@dohc/interface-words/notices";
import { gutterHang } from "./blockControls";
import { resolveLiveBlockPositions, type BlockChangeMark } from "./changeMarksModel";
import { stopEditorMouseEvent } from "./pmHelpers";

export interface ChangeMarkOpenRequest {
  mark: BlockChangeMark;
  trigger: HTMLElement;
  mode: "hover" | "click";
}

interface ChangeMarksPluginState {
  marks: readonly BlockChangeMark[];
  decorations: DecorationSet;
}

export const changeMarksKey = new PluginKey<ChangeMarksPluginState>("dohc-change-marks");

type ChangeMarkCallbacks = {
  onOpenRef: RefObject<(request: ChangeMarkOpenRequest) => void>;
  onHoverLeaveRef: RefObject<() => void>;
};

function buildDecorations(
  doc: ProseMirrorNode,
  marks: readonly BlockChangeMark[],
  callbacks: ChangeMarkCallbacks,
): DecorationSet {
  const resolved = resolveLiveBlockPositions(doc, marks);
  if (resolved.length === 0) return DecorationSet.empty;

  const decorations: Decoration[] = [];
  const now = Date.now();
  const timeLabels = new Map<number, string>();
  for (const { mark, pos, node } of resolved) {
    const hang = gutterHang(node);
    const digits = hang === "number" ? String(node.attrs.start ?? 1).length : 0;
    const verb = mark.kind === "added" ? "Added" : "Edited";
    const { recordedAtMs } = mark.moment;
    let when = timeLabels.get(recordedAtMs);
    if (when === undefined) {
      when = relativeTime(recordedAtMs, now);
      timeLabels.set(recordedAtMs, when);
    }
    const label = `${verb} by ${mark.authorName}, ${when}. Inspect change`;

    decorations.push(
      Decoration.widget(
        pos,
        () => {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "dohc-change-mark";
          button.setAttribute("contenteditable", "false");
          button.dataset.testid = "editor-change-mark";
          button.dataset.changeKind = mark.kind;
          button.dataset.changeActor = mark.actorKind;
          if (mark.hue) button.dataset.changeHue = mark.hue;
          if (hang) button.dataset.hang = hang;
          if (digits) button.style.setProperty("--dohc-block-digits", String(digits));
          button.setAttribute("aria-label", label);
          button.setAttribute("aria-haspopup", "dialog");
          button.title = `${verb} by ${mark.authorName} · ${when}`;

          const bar = document.createElement("span");
          bar.className = "dohc-change-mark-bar";
          bar.setAttribute("aria-hidden", "true");
          button.appendChild(bar);

          if (mark.kind === "modified") {
            const second = document.createElement("span");
            second.className = "dohc-change-mark-bar";
            second.setAttribute("aria-hidden", "true");
            button.appendChild(second);
          }

          let hoverTimer: ReturnType<typeof setTimeout> | null = null;
          const clearHover = () => {
            if (hoverTimer !== null) {
              clearTimeout(hoverTimer);
              hoverTimer = null;
            }
          };

          button.addEventListener("mousedown", stopEditorMouseEvent);
          button.addEventListener("click", (event) => {
            stopEditorMouseEvent(event);
            clearHover();
            callbacks.onOpenRef.current({ mark, trigger: button, mode: "click" });
          });
          button.addEventListener("mouseenter", () => {
            clearHover();
            hoverTimer = setTimeout(() => {
              hoverTimer = null;
              if (button.isConnected) {
                callbacks.onOpenRef.current({ mark, trigger: button, mode: "hover" });
              }
            }, HOVER_INTENT_MS);
          });
          button.addEventListener("mouseleave", () => {
            clearHover();
            callbacks.onHoverLeaveRef.current();
          });
          button.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.stopPropagation();
            }
          });

          return button;
        },
        {
          side: -1,
          key: `dohc-change-mark-${mark.id}-${hang ?? "none"}-${digits}`,
        },
      ),
    );
  }

  return DecorationSet.create(doc, decorations);
}

export function setChangeMarks(state: EditorState, marks: readonly BlockChangeMark[]) {
  return state.tr.setMeta(changeMarksKey, marks).setMeta("addToHistory", false);
}

export function makeChangeMarksPlugin(
  options: ChangeMarkCallbacks & { marks: () => readonly BlockChangeMark[] },
) {
  return new Plugin<ChangeMarksPluginState>({
    key: changeMarksKey,
    state: {
      init: (_, state) => {
        const marks = options.marks();
        return { marks, decorations: buildDecorations(state.doc, marks, options) };
      },
      apply(tr, previous) {
        const nextMarks = tr.getMeta(changeMarksKey) as readonly BlockChangeMark[] | undefined;
        if (nextMarks !== undefined) {
          return {
            marks: nextMarks,
            decorations: buildDecorations(tr.doc, nextMarks, options),
          };
        }
        if (!tr.docChanged) return previous;
        if (previous.decorations === DecorationSet.empty) {
          if (previous.marks.length === 0) return previous;
          return {
            marks: previous.marks,
            decorations: buildDecorations(tr.doc, previous.marks, options),
          };
        }
        return {
          marks: previous.marks,
          decorations: previous.decorations.map(tr.mapping, tr.doc),
        };
      },
    },
    props: {
      decorations: (state) => changeMarksKey.getState(state)?.decorations ?? DecorationSet.empty,
    },
  });
}
