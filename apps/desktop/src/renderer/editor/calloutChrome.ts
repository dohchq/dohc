import { documentChange, stopEditorMouseEvent } from "./pmHelpers";
import { ownersByPlace } from "./widgetOwnership";
import { isComposingKey } from "../ui/keys";
import type { Node } from "@tiptap/pm/model";
import { NodeSelection, Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

const calloutChromeKey = new PluginKey<DecorationSet>("dohc-callout-chrome");

const CALLOUT_TYPE_OPTIONS = [
  { value: "note", label: "Note" },
  { value: "tip", label: "Tip" },
  { value: "info", label: "Info" },
  { value: "warning", label: "Warning" },
  { value: "danger", label: "Danger" },
  { value: "quote", label: "Quote" },
] as const;

// Inline lucide icon geometry (StickyNote / Lightbulb / Info / AlertTriangle /
// OctagonAlert / Quote). Rendered as SVG in a vanilla decoration widget so the
// callout node stays DOM-free and shareable with the headless server schema.
const CALLOUT_ICON_PATHS: Record<string, string> = {
  note: '<path d="M15.5 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3Z"/><path d="M15 3v5.5a1 1 0 0 0 1 1H21"/>',
  tip: '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  warning:
    '<path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  danger:
    '<path d="M2.6 16.7A2 2 0 0 1 2 15.3V8.7a2 2 0 0 1 .6-1.4l4.7-4.7A2 2 0 0 1 8.7 2h6.6a2 2 0 0 1 1.4.6l4.7 4.7a2 2 0 0 1 .6 1.4v6.6a2 2 0 0 1-.6 1.4l-4.7 4.7a2 2 0 0 1-1.4.6H8.7a2 2 0 0 1-1.4-.6z"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
  quote:
    '<path d="M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v1a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/><path d="M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v1a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/>',
};

const SVG_NS = "http://www.w3.org/2000/svg";

function makeCalloutSvg(pathMarkup: string, className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", className);
  svg.innerHTML = pathMarkup;
  return svg;
}

function calloutIconPath(type: string): string {
  return CALLOUT_ICON_PATHS[type] ?? CALLOUT_ICON_PATHS.note;
}

function normalizeCalloutFoldAttr(value: unknown): "" | "-" | "+" {
  return value === "-" || value === "+" ? value : "";
}

// The header lives in a widget decoration placed at `calloutStart + 1` (inside
// the callout, before its first child), so `getPos()` reports that inner
// position — not the callout's own start. Resolve upward to the enclosing
// callout so every handler reads/writes the live node at the correct pos.
function resolveCallout(
  view: EditorView,
  getPos: () => number | undefined,
): { pos: number; attrs: Record<string, unknown> } | null {
  const widgetPos = getPos();
  if (widgetPos === undefined) return null;
  const $pos = view.state.doc.resolve(widgetPos);
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (node.type.name === "callout") {
      return { pos: $pos.before(depth), attrs: node.attrs as Record<string, unknown> };
    }
  }
  return null;
}

function updateCalloutAttr(
  view: EditorView,
  getPos: () => number | undefined,
  patch: Record<string, unknown>,
): void {
  if (view.editable === false) return;
  const callout = resolveCallout(view, getPos);
  if (!callout) return;
  view.dispatch(
    view.state.tr.setNodeMarkup(callout.pos, undefined, { ...callout.attrs, ...patch }),
  );
}

function buildCalloutHeader(
  view: EditorView,
  getPos: () => number | undefined,
  attrs: { type: string; fold: "" | "-" | "+"; title: string },
): HTMLElement {
  const header = document.createElement("div");
  header.className = "dohc-callout-header";
  header.setAttribute("contenteditable", "false");

  // Clicking the header's non-interactive area selects the whole callout
  // (NodeSelection). This is the only mouse path to select a folded callout —
  // its body is hidden, and the widget's stopEvent keeps header clicks from
  // ever reaching ProseMirror — and without a selection a folded callout
  // cannot be deleted from the keyboard at all.
  header.addEventListener("mousedown", (event) => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target?.closest("button, select, input")) return;
    stopEditorMouseEvent(event);
    const callout = resolveCallout(view, getPos);
    if (!callout) return;
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, callout.pos)));
    view.focus();
  });

  // Assigned once the title input + its commit logic exist below. The fold
  // toggle calls this first so an in-progress title edit is flushed before the
  // header is reminted: the chevron's `mousedown` preventDefault keeps focus on
  // the input (so it never blurs), and toggling fold changes the decoration key
  // and remints the widget — which would drop the input (and its `getPos`)
  // before the edit ever committed.
  let commitFocusedTitle: () => void = () => {};

  const folded = attrs.fold === "-";
  const chevron = document.createElement("button");
  chevron.type = "button";
  chevron.className = "dohc-callout-fold";
  chevron.setAttribute("aria-label", folded ? "Expand callout" : "Collapse callout");
  chevron.setAttribute("aria-expanded", folded ? "false" : "true");
  chevron.disabled = view.editable === false;
  chevron.appendChild(makeCalloutSvg('<path d="m9 18 6-6-6-6"/>', "dohc-callout-chevron"));
  chevron.addEventListener("mousedown", stopEditorMouseEvent);
  chevron.addEventListener("click", (event) => {
    stopEditorMouseEvent(event);
    commitFocusedTitle();
    const callout = resolveCallout(view, getPos);
    if (!callout) return;
    updateCalloutAttr(view, getPos, {
      fold: callout.attrs.fold === "-" ? "" : "-",
    });
  });

  const icon = document.createElement("span");
  icon.className = "dohc-callout-icon";
  icon.appendChild(makeCalloutSvg(calloutIconPath(attrs.type), "dohc-callout-icon-svg"));

  const typePicker = document.createElement("div");
  typePicker.className = "dohc-callout-type-picker";

  const typeTrigger = document.createElement("button");
  typeTrigger.type = "button";
  typeTrigger.className = "dohc-callout-type-trigger";
  typeTrigger.setAttribute("aria-label", "Change callout type");
  typeTrigger.setAttribute("aria-haspopup", "listbox");
  typeTrigger.setAttribute("aria-expanded", "false");
  typeTrigger.disabled = view.editable === false;

  const hasKnownType = CALLOUT_TYPE_OPTIONS.some((option) => option.value === attrs.type);
  const typeOptions = hasKnownType
    ? CALLOUT_TYPE_OPTIONS
    : [{ value: attrs.type, label: attrs.type }, ...CALLOUT_TYPE_OPTIONS];
  const currentType = typeOptions.find((option) => option.value === attrs.type);
  const typeLabel = document.createElement("span");
  typeLabel.textContent = currentType?.label ?? attrs.type;
  typeTrigger.append(
    typeLabel,
    makeCalloutSvg('<path d="m6 9 6 6 6-6"/>', "dohc-callout-type-chevron"),
  );

  const typeMenu = document.createElement("div");
  typeMenu.className = "dohc-callout-type-menu dohc-popover";
  typeMenu.setAttribute("role", "listbox");
  typeMenu.setAttribute("aria-label", "Callout type");
  typeMenu.hidden = true;

  const typeButtons: HTMLButtonElement[] = [];
  const focusTypeButton = (index: number) => {
    if (!typeButtons.length) return;
    typeButtons[(index + typeButtons.length) % typeButtons.length]?.focus();
  };

  const ensureTypeMenuOptions = () => {
    if (typeButtons.length > 0) return;
    for (const [index, option] of typeOptions.entries()) {
      const optionButton = document.createElement("button");
      optionButton.type = "button";
      optionButton.className = "dohc-callout-type-option";
      optionButton.setAttribute("role", "option");
      optionButton.setAttribute("aria-selected", String(option.value === attrs.type));
      optionButton.dataset.calloutType = option.value;
      const optionIcon = makeCalloutSvg(
        calloutIconPath(option.value),
        "dohc-callout-type-option-icon",
      );
      const optionLabel = document.createElement("span");
      optionLabel.textContent = option.label;
      optionButton.append(optionIcon, optionLabel);
      optionButton.addEventListener("mousedown", (event) => event.stopPropagation());
      optionButton.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        setTypeMenuOpen(false);
        commitFocusedTitle();
        const liveCallout = resolveCallout(view, getPos);
        const liveType = liveCallout ? String(liveCallout.attrs.calloutType ?? "note") : null;
        if (liveType !== null && option.value !== liveType) {
          updateCalloutAttr(view, getPos, { calloutType: option.value });
        } else {
          typeTrigger.focus();
        }
      });
      optionButton.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setTypeMenuOpen(false);
          typeTrigger.focus();
        } else if (event.key === "ArrowDown") {
          event.preventDefault();
          event.stopPropagation();
          focusTypeButton(index + 1);
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          event.stopPropagation();
          focusTypeButton(index - 1);
        } else if (event.key === "Home") {
          event.preventDefault();
          event.stopPropagation();
          focusTypeButton(0);
        } else if (event.key === "End") {
          event.preventDefault();
          event.stopPropagation();
          focusTypeButton(typeButtons.length - 1);
        }
      });
      typeButtons.push(optionButton);
      typeMenu.appendChild(optionButton);
    }
  };

  const setTypeMenuOpen = (open: boolean) => {
    if (open) ensureTypeMenuOptions();
    typeMenu.hidden = !open;
    typeTrigger.setAttribute("aria-expanded", String(open));
    typePicker.classList.toggle("is-open", open);
  };

  typeTrigger.addEventListener("mousedown", (event) => event.stopPropagation());
  typeTrigger.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    setTypeMenuOpen(typeMenu.hidden !== false);
  });
  typeTrigger.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      setTypeMenuOpen(true);
      focusTypeButton(
        Math.max(
          0,
          typeOptions.findIndex((option) => option.value === attrs.type),
        ),
      );
    } else if (event.key === "Escape" && !typeMenu.hidden) {
      event.preventDefault();
      event.stopPropagation();
      setTypeMenuOpen(false);
    }
  });
  // The browser moves focus to the pressed option only after focusout.
  typePicker.addEventListener("focusout", (event) => {
    const next = event.relatedTarget;
    if (!(next instanceof globalThis.Node) || !typePicker.contains(next)) setTypeMenuOpen(false);
  });
  typePicker.append(typeTrigger, typeMenu);

  // Read the callout's current title from the live doc (not this render
  // closure's `attrs`, which goes stale the moment a remote/agent edit lands).
  const liveCalloutTitle = (): string | null => {
    const callout = resolveCallout(view, getPos);
    return callout ? String(callout.attrs.title ?? "") : null;
  };

  const input = document.createElement("input");
  input.type = "text";
  input.className = "dohc-callout-title-input";
  input.placeholder = "Add a title…";
  input.value = attrs.title;
  input.disabled = view.editable === false;

  // Title captured when the input gained focus. commitTitle uses it to tell a
  // real user edit apart from a stale value sitting over a newer live title.
  let focusTitle = attrs.title;

  input.addEventListener("mousedown", (event) => event.stopPropagation());
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (isComposingKey(event)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      const callout = resolveCallout(view, getPos);
      if (callout && view.editable !== false) {
        const patch: Record<string, unknown> = {};
        if (input.value !== focusTitle && input.value !== String(callout.attrs.title ?? "")) {
          patch.title = input.value;
          focusTitle = input.value;
        }
        if (callout.attrs.fold === "-") {
          patch.fold = "";
        }
        let tr = view.state.tr;
        if (Object.keys(patch).length > 0) {
          tr = tr.setNodeMarkup(callout.pos, undefined, { ...callout.attrs, ...patch });
        }
        const insidePos = Math.min(callout.pos + 1, tr.doc.content.size);
        tr = tr.setSelection(TextSelection.near(tr.doc.resolve(insidePos), 1));
        view.dispatch(tr);
        view.focus();
      } else {
        input.blur();
        view.focus();
      }
    }
    if (event.key === "Escape") {
      event.preventDefault();
      // Cancel to the current node title, not the stale closure snapshot.
      const liveTitle = liveCalloutTitle() ?? attrs.title;
      input.value = liveTitle;
      focusTitle = liveTitle;
      input.blur();
      view.focus();
    }
  });
  const commitTitle = () => {
    const liveTitle = liveCalloutTitle();
    if (liveTitle === null) return;
    // Input still shows what it did at focus => no user edit this session; do
    // not overwrite a concurrent remote/agent title change that landed while
    // the input was focused.
    if (input.value === focusTitle) return;
    if (input.value === liveTitle) return;
    updateCalloutAttr(view, getPos, { title: input.value });
  };
  commitFocusedTitle = commitTitle;

  input.addEventListener("focus", () => {
    focusTitle = liveCalloutTitle() ?? input.value;
  });
  input.addEventListener("change", commitTitle);
  input.addEventListener("blur", () => {
    commitTitle();
    // Re-sync to the live title in case a remote/agent change landed while the
    // input was focused (reconcileTitleInputs defers to focused inputs, so the
    // final catch-up happens here once the user leaves the field).
    input.value = liveCalloutTitle() ?? input.value;
  });

  header.append(chevron, icon, typePicker, input);
  return header;
}

// An owner key, not the absolute pos, keys the widget. A collaborator or agent
// edit before a callout shifts its pos, and keying on pos would remint the
// widget on every such edit, dropping a focused, uncommitted title input
// without a blur (the commit never fires). The key intentionally omits title:
// a title-only change reuses this widget DOM (no caret-dropping remint) and
// reconcileTitleInputs re-seeds the input value instead. type/fold DO alter
// the header chrome, so they stay in the key.
function calloutHeader(node: Node, pos: number, ownerKey: string): Decoration {
  const type = String(node.attrs.calloutType ?? "note");
  const fold = normalizeCalloutFoldAttr(node.attrs.fold);
  const title = String(node.attrs.title ?? "");
  return Decoration.widget(
    pos + 1,
    (view, getPos) => buildCalloutHeader(view, getPos, { type, fold, title }),
    {
      side: -1,
      key: `callout-${ownerKey}-${type}-${fold}`,
      ownerKey,
      ignoreSelection: true,
      stopEvent: () => true,
    },
  );
}

// Calls `visit` for each callout that overlaps from..to. A textblock holds
// only inline content, so the walk never enters one.
function calloutsBetween(
  doc: Node,
  from: number,
  to: number,
  visit: (node: Node, pos: number) => void,
): void {
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name !== "callout") return !node.isTextblock;
    visit(node, pos);
    return true;
  });
}

// After a view update, re-seed each changed callout's title input from its
// live node title so a remote/agent rename shows immediately (the decoration
// key omits title, so the widget itself is reused rather than reminted). The
// input the user is actively editing is skipped. Deferring the sync until blur
// keeps the caret from being yanked mid-edit.
function reconcileTitleInputs(view: EditorView, from: number, to: number): void {
  calloutsBetween(view.state.doc, from, to, (node, pos) => {
    const dom = view.nodeDOM(pos);
    if (!(dom instanceof HTMLElement)) return;
    const input = dom.querySelector<HTMLInputElement>(".dohc-callout-title-input");
    if (!input || document.activeElement === input) return;
    const title = String(node.attrs.title ?? "");
    if (input.value !== title) input.value = title;
  });
}

export function makeCalloutChromePlugin() {
  let nextId = 0;
  const nextOwnerKey = () => String(nextId++);
  return new Plugin<DecorationSet>({
    key: calloutChromeKey,
    state: {
      init(_, instance) {
        const headers: Decoration[] = [];
        calloutsBetween(instance.doc, 0, instance.doc.content.size, (node, pos) => {
          headers.push(calloutHeader(node, pos, nextOwnerKey()));
        });
        return DecorationSet.create(instance.doc, headers);
      },
      // Only callouts the edit changed get a new header. A changed callout's
      // range starts at the callout, so a header inside the edit is the only
      // one to replace. Each keeps the owner of the header at its place among
      // the callouts, as when every header was keyed by that place.
      apply(tr, old) {
        if (!tr.docChanged) return old;
        const { range, mapping } = documentChange(tr.before, tr.doc);
        const decorations = old.map(mapping, tr.doc);
        if (!range) return decorations;
        const callouts: Array<{ node: Node; pos: number }> = [];
        calloutsBetween(tr.doc, range.from, range.to, (node, pos) => {
          if (pos + 1 >= range.from && pos + 1 <= range.to) callouts.push({ node, pos });
        });
        const owners = ownersByPlace(
          old.find(range.from, range.toBefore),
          callouts.map(({ pos }) => pos + 1),
        );
        const headers = callouts.map(({ node, pos }) =>
          calloutHeader(node, pos, owners.get(pos + 1) ?? nextOwnerKey()),
        );
        return decorations.remove(decorations.find(range.from, range.to)).add(tr.doc, headers);
      },
    },
    view() {
      return {
        update: (view, previous) => {
          const { range } = documentChange(previous.doc, view.state.doc);
          if (range) reconcileTitleInputs(view, range.from, range.to);
        },
      };
    },
    props: {
      decorations(state) {
        return calloutChromeKey.getState(state);
      },
    },
  });
}
