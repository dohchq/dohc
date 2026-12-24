import {
  baseKeymap,
  chainCommands,
  exitCode,
  lift,
  setBlockType,
  toggleMark,
  wrapIn,
} from "@tiptap/pm/commands";
import {
  InputRule,
  inputRules,
  textblockTypeInputRule,
  wrappingInputRule,
} from "@tiptap/pm/inputrules";
import { keymap } from "@tiptap/pm/keymap";
import {
  DOMSerializer,
  Fragment,
  Mark,
  Slice,
  type Attrs,
  type DOMOutputSpec,
  type MarkType,
  type Node as ProseMirrorNode,
  type NodeType,
  type ResolvedPos,
  type Schema,
} from "@tiptap/pm/model";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "@tiptap/pm/schema-list";
import {
  EditorState,
  Selection,
  TextSelection,
  type Command,
  type Transaction,
} from "@tiptap/pm/state";
import { findWrapping } from "@tiptap/pm/transform";
import { EditorView } from "@tiptap/pm/view";
import type * as Y from "yjs";
import {
  changeChildList,
  editOutline,
  outlineState,
  parseMarkdownListClipboard,
  type OutlineAction,
} from "./outlineEditing.js";
import { arrivalCue } from "./arrivalCue.js";
import { caretBeforeRemoteChanges } from "./caretBeforeRemoteChanges.js";
import { literalPunctuationPlugin } from "./literalPunctuationPlugin.js";
import {
  bodySequencePlugin,
  createBodySequenceHistory,
  redoBodySequence,
  undoBodySequence,
  type BodySequenceUnwritten,
} from "./bodySequenceEditor.js";
import {
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
  readsBodySequence,
} from "./bodySequenceStore.js";
import { getDohcProseMirrorSchema } from "./import-export.js";

/** A live page as Markdown, so a browser can hand back text it could not send. */
export { yDocToMarkdown } from "./import-export.js";

const BLOB_IMAGE = /^\/api\/view\/blob\/[a-f0-9]{64}(?:\?session=[A-Za-z0-9_-]{12})?$/u;
/** An object URL as `URL.createObjectURL` makes one, in a page served from a file or a web origin. */
const OBJECT_URL = /^blob:(?:null|https?:\/\/[^/\s?#]+)\/[A-Za-z0-9-]+$/u;

export type LiveEditorMark = "bold" | "italic" | "strike" | "code" | "highlight";

export interface LiveEditorToolbarState {
  outline: ReturnType<typeof outlineState>;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  heading: 0 | 1 | 2 | 3;
  bulletList: boolean;
  orderedList: boolean;
  taskList: boolean;
  blockquote: boolean;
  codeBlock: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

function hasMark(state: EditorState, markType: MarkType | undefined): boolean {
  if (!markType) return false;
  if (state.selection.empty) {
    return Boolean(markType.isInSet(state.storedMarks || state.selection.$from.marks()));
  }
  return state.doc.rangeHasMark(state.selection.from, state.selection.to, markType);
}

function activeBlock(state: EditorState): { node: ProseMirrorNode; $pos: ResolvedPos } {
  const { $from } = state.selection;
  if ($from.depth > 0) return { node: $from.parent, $pos: $from };
  const inner = TextSelection.findFrom($from, 1, true);
  if (inner) return { node: inner.$from.parent, $pos: inner.$from };
  return { node: $from.parent, $pos: $from };
}

function inAncestor(state: EditorState, nodeType: NodeType | undefined): boolean {
  if (!nodeType) return false;
  const { $pos } = activeBlock(state);
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    if ($pos.node(depth).type === nodeType) return true;
  }
  return false;
}

function activeHeading(state: EditorState, schema: Schema): 0 | 1 | 2 | 3 {
  const { node } = activeBlock(state);
  if (node.type !== schema.nodes.heading) return 0;
  const level = Number(node.attrs.level);
  return level === 1 || level === 2 || level === 3 ? level : 0;
}

function readToolbarState(
  state: EditorState,
  schema: Schema,
  history: Y.UndoManager,
  phone?: boolean,
): LiveEditorToolbarState {
  const outline = phone ? outlineState(state) : null;
  return {
    outline,
    bold: hasMark(state, schema.marks.bold),
    italic: hasMark(state, schema.marks.italic),
    strike: hasMark(state, schema.marks.strike),
    code: hasMark(state, schema.marks.code),
    heading: activeHeading(state, schema),
    bulletList: outline
      ? outline.list === "bulletList"
      : inAncestor(state, schema.nodes.bulletList),
    orderedList: outline
      ? outline.list === "orderedList"
      : inAncestor(state, schema.nodes.orderedList),
    taskList: outline ? outline.list === "taskList" : inAncestor(state, schema.nodes.taskList),
    blockquote: inAncestor(state, schema.nodes.blockquote),
    codeBlock: activeBlock(state).node.type === schema.nodes.codeBlock,
    canUndo: history.undoStack.length > 0,
    canRedo: history.redoStack.length > 0,
  };
}

function sameToolbarState(left: LiveEditorToolbarState, right: LiveEditorToolbarState): boolean {
  return (
    left.outline?.moveUp === right.outline?.moveUp &&
    left.outline?.moveDown === right.outline?.moveDown &&
    left.outline?.list === right.outline?.list &&
    left.outline?.checked === right.outline?.checked &&
    left.bold === right.bold &&
    left.italic === right.italic &&
    left.strike === right.strike &&
    left.code === right.code &&
    left.heading === right.heading &&
    left.bulletList === right.bulletList &&
    left.orderedList === right.orderedList &&
    left.taskList === right.taskList &&
    left.blockquote === right.blockquote &&
    left.codeBlock === right.codeBlock &&
    left.canUndo === right.canUndo &&
    left.canRedo === right.canRedo
  );
}

function setHeadingCommand(schema: Schema, level: 0 | 1 | 2 | 3): Command {
  const { heading, paragraph } = schema.nodes;
  return (state, dispatch, view) => {
    if (!heading || !paragraph) return false;
    const { node } = activeBlock(state);
    if (level === 0 || (node.type === heading && Number(node.attrs.level) === level)) {
      return setBlockType(paragraph)(state, dispatch, view);
    }
    return setBlockType(heading, { level })(state, dispatch, view);
  };
}

function changeListKind(
  state: EditorState,
  depth: number,
  listType: NodeType,
  itemType: NodeType,
): Transaction | null {
  const { selection } = state;
  if (!(selection instanceof TextSelection)) return null;
  const { $from, $to } = selection;
  if ($from.depth !== depth + 2 || $to.depth !== depth + 2) return null;
  if ($to.before(depth) !== $from.before(depth)) return null;
  const holder = $from.node(depth - 1).type.name;
  if (holder === "listItem" || holder === "taskItem") return null;
  const list = $from.node(depth);
  const items: ProseMirrorNode[] = [];
  for (let at = $from.index(depth); at <= $to.index(depth); at++) {
    const item = list.child(at);
    if (item.childCount !== 1 || !itemType.validContent(item.content)) return null;
    items.push(itemType.create(null, item.content));
  }
  const start = $from.start(depth);
  const before = $from.before(depth + 1) - start;
  const after = $to.after(depth + 1) - start;
  const lists = [listType.create(null, items)];
  if (before > 0) lists.unshift(list.copy(list.content.cut(0, before)));
  if (after < list.content.size) lists.push(list.copy(list.content.cut(after)));
  const tr = state.tr.replaceWith($from.before(depth), $from.after(depth), lists);
  const shift = before > 0 ? 2 : 0;
  return tr
    .setSelection(TextSelection.create(tr.doc, selection.anchor + shift, selection.head + shift))
    .scrollIntoView();
}

/** Turns the lines in the selection into a list of `target`'s kind, or out of it when they are one. */
export function toggleListCommand(
  schema: Schema,
  target: "bulletList" | "orderedList" | "taskList",
): Command {
  const listType = schema.nodes[target];
  const targetItemType = target === "taskList" ? schema.nodes.taskItem : schema.nodes.listItem;
  return (state, dispatch, view) => {
    if (!listType || !targetItemType) return false;
    const { $from } = state.selection;
    let enclosingListDepth = -1;
    for (let depth = $from.depth; depth > 0; depth -= 1) {
      const name = $from.node(depth).type.name;
      if (name === "bulletList" || name === "orderedList" || name === "taskList") {
        enclosingListDepth = depth;
        break;
      }
    }
    if (enclosingListDepth > 0) {
      const currentList = $from.node(enclosingListDepth);
      const currentItemType =
        currentList.type.name === "taskList" ? schema.nodes.taskItem : schema.nodes.listItem;
      if (!currentItemType) return false;
      if (currentList.type === listType) {
        return liftListItem(currentItemType)(state, dispatch, view);
      }
      const tr = dispatch ? state.tr : undefined;
      const child = changeChildList(state, listType, targetItemType, null, tr);
      if (child !== null) {
        if (child && tr) dispatch?.(tr.scrollIntoView());
        return child;
      }
      const changed = changeListKind(state, enclosingListDepth, listType, targetItemType);
      if (changed) {
        dispatch?.(changed);
        return true;
      }
      let liftTr: Transaction | null = null;
      const lifted = liftListItem(currentItemType)(
        state,
        (tr) => {
          liftTr = tr;
        },
        view,
      );
      if (!lifted || !liftTr) return false;
      const afterLift = state.apply(liftTr);
      let wrapTr: Transaction | null = null;
      const wrapped = wrapInList(listType)(
        afterLift,
        (tr) => {
          wrapTr = tr;
        },
        view,
      );
      if (!wrapped || !wrapTr) return false;
      if (!dispatch) return true;
      const combined = state.tr;
      for (const step of (liftTr as Transaction).steps) combined.step(step);
      for (const step of (wrapTr as Transaction).steps) combined.step(step);
      combined.setSelection(
        Selection.fromJSON(combined.doc, (wrapTr as Transaction).selection.toJSON()),
      );
      dispatch(combined.scrollIntoView());
      return true;
    }
    return wrapInList(listType)(state, dispatch, view);
  };
}

function toggleBlockquoteCommand(schema: Schema): Command {
  const blockquote = schema.nodes.blockquote;
  return (state, dispatch, view) => {
    if (!blockquote) return false;
    if (inAncestor(state, blockquote)) return lift(state, dispatch);
    return wrapIn(blockquote)(state, dispatch, view);
  };
}

function toggleCodeBlockCommand(schema: Schema): Command {
  const { codeBlock, paragraph } = schema.nodes;
  return (state, dispatch, view) => {
    if (!codeBlock || !paragraph) return false;
    if (state.selection.$from.parent.type === codeBlock) {
      return setBlockType(paragraph)(state, dispatch, view);
    }
    return setBlockType(codeBlock)(state, dispatch, view);
  };
}

function insertHardBreakCommand(schema: Schema): Command {
  const hardBreak = schema.nodes.hardBreak;
  return (state, dispatch) => {
    if (!hardBreak) return false;
    if (dispatch) {
      dispatch(state.tr.replaceSelectionWith(hardBreak.create()).scrollIntoView());
    }
    return true;
  };
}

function enterShortcutCommand(schema: Schema): Command {
  const { codeBlock, horizontalRule, paragraph } = schema.nodes;
  return (state, dispatch) => {
    const { $from, empty } = state.selection;
    if (!empty || !paragraph || $from.parent.type !== paragraph) return false;
    if ($from.parentOffset !== $from.parent.content.size) return false;
    const text = $from.parent.textContent;
    const fence = /^```([a-z0-9_-]*)$/i.exec(text);
    if (fence && codeBlock) {
      if (dispatch) {
        const from = $from.before();
        const to = $from.after();
        const node = codeBlock.create({ language: fence[1] || null });
        const tr = state.tr.replaceWith(from, to, node);
        tr.setSelection(TextSelection.near(tr.doc.resolve(from + 1)));
        dispatch(tr.scrollIntoView());
      }
      return true;
    }
    if (/^(?:---|___|\*\*\*)$/.test(text) && horizontalRule) {
      if (dispatch) {
        const from = $from.before();
        const to = $from.after();
        const tr = state.tr.replaceWith(from, to, [horizontalRule.create(), paragraph.create()]);
        tr.setSelection(TextSelection.near(tr.doc.resolve(from + 2)));
        dispatch(tr.scrollIntoView());
      }
      return true;
    }
    return false;
  };
}

function applyTaskChecked(
  tr: Transaction,
  pos: number,
  taskItem: NodeType,
  checked: boolean,
): void {
  const $after = tr.doc.resolve(pos);
  for (let depth = $after.depth; depth > 0; depth -= 1) {
    if ($after.node(depth).type === taskItem) {
      tr.setNodeMarkup($after.before(depth), taskItem, { checked });
      break;
    }
  }
}

function buildMarkdownInputRules(schema: Schema, canEdit: () => boolean) {
  const rules: InputRule[] = [];
  const {
    blockquote,
    bulletList,
    codeBlock,
    heading,
    horizontalRule,
    listItem,
    orderedList,
    paragraph,
    taskItem,
    taskList,
  } = schema.nodes;

  const guard = (rule: InputRule): InputRule => {
    const raw = rule as unknown as {
      match: RegExp;
      handler:
        | string
        | ((
            state: EditorState,
            match: RegExpMatchArray,
            start: number,
            end: number,
          ) => Transaction | null);
    };
    const original = raw.handler;
    return new InputRule(raw.match, (state, match, start, end) => {
      if (!canEdit()) return null;
      return typeof original === "function"
        ? original(state, match, start, end)
        : state.tr.insertText(original, start, end);
    });
  };

  if (heading) {
    rules.push(
      guard(
        textblockTypeInputRule(/^(#{1,6})\s$/, heading, (match) => ({
          level: match[1]!.length,
        })),
      ),
    );
  }

  if (paragraph && taskList && taskItem) {
    rules.push(
      new InputRule(/^\s*[-+*]\s\[([ xX])\]\s$/, (state, match, start, end) => {
        if (!canEdit()) return null;
        const $start = state.doc.resolve(start);
        if ($start.parent.type !== paragraph || $start.parentOffset !== 0) return null;
        const checked = match[1]?.toLowerCase() === "x";
        const tr = state.tr.delete(start, end);
        const $pos = tr.doc.resolve(tr.mapping.map(start));
        const range = $pos.blockRange();
        if (!range) return null;
        const wrapping = findWrapping(range, taskList);
        if (!wrapping) return null;
        tr.wrap(range, wrapping);
        applyTaskChecked(tr, tr.mapping.map(start), taskItem, checked);
        return tr;
      }),
    );
  }

  if (paragraph && bulletList && listItem && taskList && taskItem) {
    rules.push(
      new InputRule(/^\[([ xX])\]\s$/, (state, match, start, end) => {
        if (!canEdit()) return null;
        const $start = state.doc.resolve(start);
        if ($start.parent.type !== paragraph || $start.parentOffset !== 0) return null;
        const itemDepth = $start.depth - 1;
        const listDepth = $start.depth - 2;
        if (
          itemDepth < 1 ||
          listDepth < 1 ||
          $start.node(itemDepth).type !== listItem ||
          $start.node(listDepth).type !== bulletList ||
          $start.index(itemDepth) !== 0
        ) {
          return null;
        }
        const checked = match[1]?.toLowerCase() === "x";
        const tr = state.tr.delete(start, end);
        const $pos = tr.doc.resolve(tr.mapping.map(start));
        if ($pos.node(listDepth).childCount === 1) {
          const listFrom = $pos.before(listDepth);
          const listTo = $pos.after(listDepth);
          const replacement = taskList.create(
            null,
            taskItem.create({ checked }, $pos.node(itemDepth).content),
          );
          tr.replaceWith(listFrom, listTo, replacement);
          tr.setSelection(TextSelection.near(tr.doc.resolve(listFrom + 3)));
          return tr;
        }
        const afterDelete = state.apply(tr);
        let liftedTr: Transaction | null = null;
        const lifted = liftListItem(listItem)(afterDelete, (stepTr) => {
          liftedTr = stepTr;
        });
        if (!lifted || !liftedTr) return null;
        for (const step of (liftedTr as Transaction).steps) tr.step(step);
        const $lifted = tr.doc.resolve(tr.mapping.map(start));
        const wrapRange = $lifted.blockRange();
        if (!wrapRange) return null;
        const wrapping = findWrapping(wrapRange, taskList);
        if (!wrapping) return null;
        tr.wrap(wrapRange, wrapping);
        applyTaskChecked(tr, tr.mapping.map(start), taskItem, checked);
        return tr;
      }),
    );
  }

  if (bulletList) {
    rules.push(guard(wrappingInputRule(/^\s*([-+*])\s$/, bulletList)));
  }

  if (orderedList) {
    rules.push(
      guard(
        wrappingInputRule(
          /^(\d+)\.\s$/,
          orderedList,
          (match) => ({ start: Number(match[1]) }),
          (match, node) => node.childCount + Number(node.attrs.start ?? 1) === Number(match[1]),
        ),
      ),
    );
  }

  if (blockquote) {
    rules.push(guard(wrappingInputRule(/^\s*>\s$/, blockquote)));
  }

  if (codeBlock) {
    rules.push(
      guard(
        textblockTypeInputRule(/^```([a-z0-9_-]*)\s$/i, codeBlock, (match) => ({
          language: match[1] || null,
        })),
      ),
    );
  }

  if (horizontalRule && paragraph) {
    rules.push(
      new InputRule(/^(?:---|___|\*\*\*)\s$/, (state, _match, start, end) => {
        if (!canEdit()) return null;
        const $start = state.doc.resolve(start);
        if ($start.parent.type !== paragraph || $start.parentOffset !== 0 || end !== $start.end()) {
          return null;
        }
        const from = $start.before();
        const to = $start.after();
        const tr = state.tr.replaceWith(from, to, [horizontalRule.create(), paragraph.create()]);
        tr.setSelection(TextSelection.near(tr.doc.resolve(from + 2)));
        return tr;
      }),
    );
  }

  return inputRules({ rules });
}

/**
 * An editor on the body of a note in format 2. It throws for a note that doesn't read in format 2.
 * Admission remains the session owner's responsibility. `edit` runs `change` and nothing else: a
 * transaction it opens around `change` is recorded whole as this editor's undo step. `unwritten`
 * hears why a change was not written.
 */
const renderSpec = DOMSerializer.renderSpec as (
  doc: Document,
  structure: DOMOutputSpec,
  xmlNS: string | null,
  blockArraysIn: Attrs,
) => { dom: HTMLElement; contentDOM?: HTMLElement };

/**
 * How a page shows its images. `resolveImage` names a share's blob URL at once. `loadImage` loads an image later, as
 * the host decides for the element holding its place, and answers with an object URL the host made from checked image
 * bytes, or null; anything but an object URL is refused.
 */
export interface ImageSource {
  resolveImage?: (src: string) => string | null;
  loadImage?: (src: string, holder: HTMLElement) => Promise<string | null>;
}

function imageTag(doc: Document, node: ProseMirrorNode, url: string): HTMLImageElement {
  const img = doc.createElement("img");
  img.src = url;
  img.alt = String(node.attrs.alt ?? "");
  if (typeof node.attrs.title === "string" && node.attrs.title.length > 0) {
    img.title = node.attrs.title;
  }
  return img;
}

/**
 * An image as the editor draws it: a blob the page may show, or its alt text in brackets. An image the host loads
 * shows its alt text in a holder that keeps its place, until the image takes it, or for good if the image fails.
 */
function imageElement(doc: Document, node: ProseMirrorNode, images: ImageSource): HTMLElement {
  const src = String(node.attrs.src ?? "");
  const alt = node.attrs.alt ? `[Image: ${String(node.attrs.alt)}]` : "[Image]";
  const resolved = images.resolveImage?.(src) ?? null;
  if (resolved && BLOB_IMAGE.test(resolved)) return imageTag(doc, node, resolved);
  const dom = doc.createElement("span");
  dom.textContent = alt;
  if (!images.loadImage) return dom;
  dom.className = "dohc-image";
  void images.loadImage(src, dom).then(
    (url) => {
      if (!url || !OBJECT_URL.test(url)) return;
      const img = imageTag(doc, node, url);
      img.dataset.src = src;
      img.addEventListener("error", () => (dom.textContent = alt), { once: true });
      dom.replaceChildren(img);
    },
    () => undefined,
  );
  return dom;
}

/** What a tapped link names: a Markdown link's `href` or a shown image's source, or a `[[wikilink]]`'s target. */
export type LinkTap = (href: string, kind: "markdown" | "wikilink") => void;

/** The link, wikilink or shown image a tap landed on, and what it opens. */
function tapped(
  target: EventTarget | null,
): { href: string | null; kind: "markdown" | "wikilink" } | null {
  if (!(target instanceof Element)) return null;
  const link = target.closest("a");
  if (link) return { href: link.getAttribute("href"), kind: "markdown" };
  const wikilink = target.closest("[data-dohc-wikilink]");
  if (wikilink) return { href: wikilink.getAttribute("data-dohc-wikilink"), kind: "wikilink" };
  const image = target.closest(".dohc-image > img");
  return image ? { href: image.getAttribute("data-src"), kind: "markdown" } : null;
}

/** A to-do's elements as the editor draws them: its box and marker in a label, then its text. */
function taskItemElements(doc: Document) {
  const dom = doc.createElement("li"),
    label = doc.createElement("label"),
    box = doc.createElement("input"),
    contentDOM = doc.createElement("div");
  dom.dataset.type = "taskItem";
  label.contentEditable = "false";
  box.type = "checkbox";
  return { dom, label, box, contentDOM };
}

function showTaskItem(dom: HTMLElement, box: HTMLInputElement, node: ProseMirrorNode) {
  dom.dataset.checked = String(node.attrs.checked === true);
  box.checked = node.attrs.checked === true;
  box.setAttribute("aria-label", node.textContent || "To-do");
}

/**
 * Draws a note's body read-only, as `mountLiveBodyEditor` draws it when it can't edit, without an editor or a Y.Doc:
 * the same elements and attributes, following ProseMirror's view in WebKit and Chrome, where pages run. A tap on a
 * to-do box does nothing, and a tap on a link, a wikilink or a shown image goes to `onLinkTap` instead of navigating.
 */
export function renderReadOnlyBody(
  element: HTMLElement,
  body: ProseMirrorNode,
  input: ImageSource & {
    label: string;
    onLinkTap?: LinkTap;
  },
): void {
  const doc = element.ownerDocument;
  const schema = body.type.schema;
  const specs = DOMSerializer.nodesFromSchema(schema);
  const draw = (node: ProseMirrorNode): { dom: HTMLElement; contentDOM?: HTMLElement | null } => {
    if (node.type.name === "image") return { dom: imageElement(doc, node, input) };
    if (node.type.name === "taskItem") {
      const { dom, label, box, contentDOM } = taskItemElements(doc);
      label.append(box, doc.createElement("span"));
      dom.append(label, contentDOM);
      showTaskItem(dom, box, node);
      return { dom, contentDOM };
    }
    // With the node's attributes, as the view passes them, so a spec taken from an attribute is refused.
    return renderSpec(doc, specs[node.type.name]!(node), null, node.attrs);
  };
  // The last element drawn for an inline node that isn't text, so a line ending in one gets the view's separator.
  let lastLeaf = null as HTMLElement | null;
  const nodes: Record<string, (node: ProseMirrorNode) => DOMOutputSpec> = { text: specs.text! };
  for (const name of Object.keys(schema.nodes)) {
    if (name === "text") continue;
    nodes[name] = (node) => {
      const { dom, contentDOM } = draw(node);
      if (!contentDOM) {
        if (dom.nodeName === "BR") {
          // A line break is editable, so a line ending in one gets no separator, as in the view.
          lastLeaf = null;
          return dom;
        }
        if (!dom.hasAttribute("contenteditable")) dom.contentEditable = "false";
        if (node.type.spec.draggable) dom.draggable = true;
        lastLeaf = dom;
        return dom;
      }
      if (!node.isTextblock) return { dom, contentDOM };
      lastLeaf = null;
      // The document holds one mark of each kind on a piece of text, as `*(*foo*)*` reads back from it.
      const content = Fragment.fromArray(
        node.children.map((child) =>
          child.mark(child.marks.reduce((set, mark) => mark.addToSet(set), Mark.none)),
        ),
      );
      contentDOM.append(serializer.serializeFragment(content, { document: doc }));
      // A line that ends without text, or with a line break, gets a break after it, so an empty line keeps its height.
      const last = node.lastChild;
      if (!last || !last.isText || (last.text ?? "").endsWith("\n")) {
        // Drawn by the serializer above, which TypeScript can't see.
        const leaf = lastLeaf as HTMLElement | null;
        if (last && !last.isText && leaf?.contentEditable === "false") {
          const separator = doc.createElement("img");
          separator.className = "ProseMirror-separator";
          separator.alt = "";
          leaf.parentNode?.append(separator);
        }
        const hack = doc.createElement("br");
        hack.className = "ProseMirror-trailingBreak";
        contentDOM.append(hack);
      }
      return dom;
    };
  }
  const serializer = new DOMSerializer(nodes, DOMSerializer.marksFromSchema(schema));
  const root = doc.createElement("div");
  root.setAttribute("contenteditable", "false");
  root.setAttribute("role", "textbox");
  root.setAttribute("aria-label", input.label);
  root.setAttribute("aria-multiline", "true");
  root.setAttribute("translate", "no");
  root.className = "ProseMirror markdown";
  // The editor shows a note with no body as one empty line.
  const shown = body.childCount > 0 ? body : (schema.topNodeType.createAndFill() ?? body);
  root.append(serializer.serializeFragment(shown.content, { document: doc }));
  root.addEventListener("click", (event) => {
    const target = tapped(event.target);
    if (target) {
      event.preventDefault();
      if (target.href) input.onLinkTap?.(target.href, target.kind);
    } else if (event.target instanceof Element && event.target.closest("input"))
      event.preventDefault();
  });
  element.append(root);
}

export function mountLiveBodyEditor(
  element: HTMLElement,
  input: {
    doc: Y.Doc;
    canEdit(): boolean;
    edit(change: () => void): boolean;
    label: string;
    unwritten?: (why: BodySequenceUnwritten) => void;
    phone?: boolean;
    onLinkTap?: LinkTap;
    /** Whether a change with this Yjs origin arrived from elsewhere, so its blocks take a class (arrivalCue.ts). */
    arrived?: (origin: unknown) => boolean;
  } & ImageSource,
) {
  if (!readsBodySequence(input.doc))
    throw new Error(
      "The editor opens only notes in format 2, and this note is in an older format.",
    );
  const schema = getDohcProseMirrorSchema();
  const history = createBodySequenceHistory(input.doc);
  const listeners = new Set<(state: LiveEditorToolbarState) => void>();
  let lastToolbar: LiveEditorToolbarState | null = null;

  const notifyToolbar = (editorState?: EditorState) => {
    const currentState = editorState ?? view.state;
    const next = readToolbarState(currentState, schema, history, input.phone);
    if (lastToolbar && sameToolbarState(lastToolbar, next)) return;
    lastToolbar = next;
    for (const listener of listeners) listener(next);
  };

  // A redo key the editor declines goes on to ProseMirror's keymap, which retries
  // Ctrl+Shift+z without Shift as Undo, and then to the browser's own history.
  const historyKey =
    (step: Command, keep: boolean): Command =>
    (state, dispatch) => {
      if (!input.canEdit()) return true;
      const done = step(state, dispatch);
      notifyToolbar();
      return done || keep;
    };

  const gated =
    (command: Command): Command =>
    (state, dispatch, editorView) =>
      input.canEdit() && command(state, dispatch, editorView);

  const formattingKeymap: Record<string, Command> = {
    "Mod-Alt-1": gated(setHeadingCommand(schema, 1)),
    "Mod-Alt-2": gated(setHeadingCommand(schema, 2)),
    "Mod-Alt-3": gated(setHeadingCommand(schema, 3)),
    "Shift-Enter": gated(chainCommands(exitCode, insertHardBreakCommand(schema))),
  };
  if (schema.marks.bold) formattingKeymap["Mod-b"] = gated(toggleMark(schema.marks.bold));
  if (schema.marks.italic) formattingKeymap["Mod-i"] = gated(toggleMark(schema.marks.italic));
  if (schema.marks.strike) {
    formattingKeymap["Mod-Shift-x"] = gated(toggleMark(schema.marks.strike));
  }
  if (schema.marks.code) formattingKeymap["Mod-e"] = gated(toggleMark(schema.marks.code));

  const enterCommands: Command[] = [enterShortcutCommand(schema)];
  const tabCommands: Command[] = [];
  const shiftTabCommands: Command[] = [];
  if (schema.nodes.taskItem) {
    enterCommands.push(splitListItem(schema.nodes.taskItem, { checked: false }));
    tabCommands.push(sinkListItem(schema.nodes.taskItem));
    shiftTabCommands.push(liftListItem(schema.nodes.taskItem));
  }
  if (schema.nodes.listItem) {
    enterCommands.push(splitListItem(schema.nodes.listItem));
    tabCommands.push(sinkListItem(schema.nodes.listItem));
    shiftTabCommands.push(liftListItem(schema.nodes.listItem));
  }
  formattingKeymap.Enter = gated(chainCommands(...enterCommands));
  if (tabCommands.length > 0) formattingKeymap.Tab = gated(chainCommands(...tabCommands));
  if (shiftTabCommands.length > 0) {
    formattingKeymap["Shift-Tab"] = gated(chainCommands(...shiftTabCommands));
  }

  const view = new EditorView(element, {
    state: EditorState.create({
      schema,
      plugins: [
        keymap({
          "Mod-z": historyKey(undoBodySequence, false),
          "Mod-Shift-z": historyKey(redoBodySequence, true),
          "Mod-y": historyKey(redoBodySequence, true),
        }),
        bodySequencePlugin({
          sequence: input.doc.getText(BODY_SEQUENCE_FIELD),
          containers: input.doc.getMap(BODY_CONTAINERS_FIELD),
          history,
          edit: input.edit,
          ...(input.unwritten ? { unwritten: input.unwritten } : {}),
        }),
        caretBeforeRemoteChanges(input.doc),
        ...(input.arrived ? [arrivalCue(input.doc, input.arrived)] : []),
        literalPunctuationPlugin(),
        buildMarkdownInputRules(schema, input.canEdit),
        keymap(formattingKeymap),
        keymap(baseKeymap),
      ],
    }),
    attributes: {
      role: "textbox",
      "aria-label": input.label,
      "aria-multiline": "true",
      class: "markdown",
    },
    editable: input.canEdit,
    dispatchTransaction(this: EditorView, transaction) {
      this.updateState(this.state.apply(transaction));
      notifyToolbar(this.state);
    },
    nodeViews: {
      image: (node) => ({ dom: imageElement(document, node, input) }),
      // The schema draws a to-do box as a bare checkbox, which only the browser toggles. This one
      // sends the tick as an edit and then shows the document's value, so a tick that isn't
      // saved doesn't stay on screen.
      taskItem(node, view, getPos) {
        const { dom, label, box, contentDOM } = taskItemElements(document);
        const show = () => showTaskItem(dom, box, node);
        box.addEventListener("mousedown", (event) => event.preventDefault());
        box.addEventListener("change", () => {
          const position = getPos();
          if (input.canEdit() && position !== undefined)
            view.dispatch(
              view.state.tr.setNodeMarkup(position, undefined, {
                ...node.attrs,
                checked: box.checked,
              }),
            );
          show();
        });
        const marker = document.createElement("span");
        // A browser joining text into the item can delete the box with it. The editor redraws
        // nothing outside the item's text, so the view puts its box back itself.
        const restore = () => {
          if (box.parentNode !== label || marker.parentNode !== label)
            label.replaceChildren(box, marker);
          if (dom.firstChild !== label) dom.insertBefore(label, dom.firstChild);
        };
        restore();
        dom.append(contentDOM);
        show();
        return {
          dom,
          contentDOM,
          update(next) {
            if (next.type !== node.type) return false;
            node = next;
            restore();
            show();
            return true;
          },
          // The box and its marker are this view's own; only the item's text is the document's.
          ignoreMutation(mutation) {
            if (mutation.type === "selection" || contentDOM.contains(mutation.target)) return false;
            restore();
            return true;
          },
        };
      },
    },
    clipboardTextParser: input.phone ? parseMarkdownListClipboard : undefined,
    handlePaste(_view, event, parsed) {
      event.preventDefault();
      const raw = event.clipboardData?.getData("text/plain");
      if (!raw || !input.canEdit()) return true;
      const normalized = raw.replace(/\r\n?/g, "\n");
      const { $from, empty } = view.state.selection;
      if (
        input.phone &&
        empty &&
        $from.depth === 1 &&
        $from.parent.content.size === 0 &&
        $from.parent.type === schema.nodes.paragraph &&
        !event.clipboardData?.getData("text/html") &&
        parsed.content.firstChild?.type.isInGroup("list")
      ) {
        const start = $from.before();
        const tr = view.state.tr.replaceWith(start, $from.after(), parsed.content);
        tr.setSelection(TextSelection.near(tr.doc.resolve(start + parsed.content.size), -1));
        history.stopCapturing();
        view.dispatch(tr.scrollIntoView());
        history.stopCapturing();
        return true;
      }
      const inCodeBlock = $from.parent.type === schema.nodes.codeBlock;
      const blocks = inCodeBlock ? [normalized] : normalized.split(/\n{2,}/);
      if (blocks.length === 1) {
        view.dispatch(view.state.tr.insertText(normalized));
        return true;
      }
      const paragraphType = schema.nodes.paragraph;
      if (!paragraphType) {
        view.dispatch(view.state.tr.insertText(normalized));
        return true;
      }
      const nodes = blocks.map((block) =>
        block.length > 0 ? paragraphType.create(null, schema.text(block)) : paragraphType.create(),
      );
      // As ProseMirror does with a paste it reads as plain text, so the plugins see it.
      let slice = new Slice(Fragment.fromArray(nodes), 1, 1);
      view.someProp("transformPasted", (transform) => {
        slice = transform(slice, view, true);
      });
      view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView());
      return true;
    },
    handleDOMEvents: {
      drop(_view, event) {
        event.preventDefault();
        return true;
      },
      // A link never navigates the page. A tap on a link, a wikilink or a shown image while reading opens it without
      // focusing the editor, so no keyboard comes up; while typing, it places the caret, unless Cmd or Ctrl is held.
      mousedown(pressed, event) {
        if (!input.onLinkTap || !tapped(event.target) || pressed.hasFocus()) return false;
        event.preventDefault();
        return true;
      },
      click(clicked, event) {
        const target = tapped(event.target);
        if (!target) return false;
        event.preventDefault();
        if (input.canEdit() && clicked.hasFocus() && !event.metaKey && !event.ctrlKey) return false;
        if (target.href) input.onLinkTap?.(target.href, target.kind);
        return true;
      },
    },
  });

  const onUndoChange = () => notifyToolbar();
  history.on("stack-item-added", onUndoChange);
  history.on("stack-item-popped", onUndoChange);
  history.on("stack-item-updated", onUndoChange);

  const runCommand = (command: Command): boolean => {
    if (!input.canEdit()) return false;
    const result = command(view.state, view.dispatch, view);
    view.focus();
    notifyToolbar();
    return result;
  };

  // Undo takes this edit by itself, apart from typing just before or after it.
  const runAlone = (command: Command): boolean => {
    history.stopCapturing();
    const result = runCommand(command);
    history.stopCapturing();
    return result;
  };

  let refocus = false;
  return {
    focus() {
      view.focus();
    },
    getToolbarState(): LiveEditorToolbarState {
      const state = readToolbarState(view.state, schema, history, input.phone);
      lastToolbar = state;
      return state;
    },
    subscribeToolbar(listener: (state: LiveEditorToolbarState) => void): () => void {
      listeners.add(listener);
      listener(this.getToolbarState());
      return () => {
        listeners.delete(listener);
      };
    },
    outline(action: OutlineAction) {
      return runAlone(editOutline(action));
    },
    toggleMark(mark: LiveEditorMark): boolean {
      const markType = schema.marks[mark];
      return markType ? runCommand(toggleMark(markType)) : false;
    },
    setHeading(level: 0 | 1 | 2 | 3): boolean {
      return runCommand(setHeadingCommand(schema, level));
    },
    toggleBulletList(): boolean {
      return runAlone(toggleListCommand(schema, "bulletList"));
    },
    toggleOrderedList(): boolean {
      return runAlone(toggleListCommand(schema, "orderedList"));
    },
    toggleTaskList(): boolean {
      return runAlone(toggleListCommand(schema, "taskList"));
    },
    toggleBlockquote(): boolean {
      return runCommand(toggleBlockquoteCommand(schema));
    },
    toggleCodeBlock(): boolean {
      return runCommand(toggleCodeBlockCommand(schema));
    },
    undo(): boolean {
      return runCommand(undoBodySequence);
    },
    redo(): boolean {
      return runCommand(redoBodySequence);
    },
    refresh() {
      const editable = input.canEdit();
      if (!editable && view.hasFocus()) refocus = true;
      view.setProps({ editable: input.canEdit });
      notifyToolbar();
      if (!editable || !refocus) return;
      refocus = false;
      const active = element.ownerDocument.activeElement;
      if (active === null || active === element.ownerDocument.body) view.focus();
    },
    destroy() {
      history.off("stack-item-added", onUndoChange);
      history.off("stack-item-popped", onUndoChange);
      history.off("stack-item-updated", onUndoChange);
      listeners.clear();
      view.destroy();
      history.destroy();
    },
  };
}

export type LiveBodyEditorHandle = ReturnType<typeof mountLiveBodyEditor>;
