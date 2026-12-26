// A page in the app's web view: icon, title, properties and body in one scroll, so the caret stays above the
// keyboard without the app coordinating two scroll views. The app passes the page in `window.__dohcPage`.
import {
  RECORD_ID_FRONTMATTER_KEY,
  type FieldDefinition,
} from "@dohc/workspace-contracts/collection";
import {
  CURRENT_READING,
  markdownToYDoc,
  NoteDoesNotFitError,
  readNote as readNoteParts,
  yDocToMarkdown,
} from "@dohc/ydoc-projection";
import { renderReadOnlyBody, type LinkTap } from "@dohc/ydoc-projection/browser-editor";
import {
  frontmatterEditsRefused,
  frontmatterValueFlowYaml,
} from "@dohc/ydoc-projection/frontmatter";
import { frontmatterMapValues } from "@dohc/ydoc-projection/frontmatter-map";
import type * as Y from "yjs";
import { post } from "./bridge";
import { opensFormat, refuseFormat } from "./format";
import { matchHeadingIndex } from "./headingAnchor";
import { createPageImages } from "./images";
import { followLive } from "./live";
import { createEditorToolbar, type EditorToolbar } from "./toolbar";

export const isHiddenPropertyKey = (key: string, field: FieldDefinition | undefined): boolean =>
  key === RECORD_ID_FRONTMATTER_KEY || (!field && (key === "title" || key === "icon"));

export interface PageConfig {
  readonly title: string;
  readonly propertyFields?: readonly FieldDefinition[];
  readonly propertiesEditable?: boolean;
  readonly relationLabels?: Readonly<Record<string, string>>;
  readonly emptyPropertyLabel?: string;
  readonly markdown: string;
  /** The app opens the page live: the text shows read-only until the live document replaces it (live.ts). */
  readonly live?: boolean;
  /** A heading to open the page at, by its text or its link anchor. */
  readonly heading?: string;
  /** Dynamic Type, as it is when the page opens. */
  readonly textScale: number;
  /** Platform minimum touch target in CSS px (44 on iOS, 48 on Android). */
  readonly touchSize?: number;
  /** The app sends the page's images when asked (editor/images.ts); without it, each shows its alt text. */
  readonly images?: boolean;
}

const formatFlow = (value: unknown): string => {
  try {
    return frontmatterValueFlowYaml(value);
  } catch {
    return "";
  }
};

export function formatProperty(
  value: unknown,
  field: FieldDefinition | undefined,
  labels: Readonly<Record<string, string>>,
  emptyLabel: string,
): string {
  if (value === null || value === undefined || value === "") return emptyLabel;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) {
    if (!value.length) return emptyLabel;
    return value
      .map((item) =>
        field?.type === "relation" && typeof item === "string"
          ? (labels[item] ?? item)
          : item !== null && typeof item === "object"
            ? formatFlow(item)
            : String(item),
      )
      .join(", ");
  }
  if (field?.type === "relation" && typeof value === "string") return labels[value] ?? value;
  if (typeof value === "object") return formatFlow(value);
  return String(value);
}

export function isEditablePropertyValue(
  value: unknown,
  field: FieldDefinition | undefined,
): boolean {
  if (field?.type === "button") return false;
  if (value === null || value === undefined) return true;
  if (typeof value === "bigint") return false;
  if (Array.isArray(value))
    return (
      (field?.type === "multi-select" || (field?.type === "relation" && field.many)) &&
      value.every((item) => typeof item === "string")
    );
  if (typeof value === "object") return false;
  if (typeof value === "number" && !Number.isFinite(value)) return false;
  if (field) {
    switch (field.type) {
      case "checkbox":
        return typeof value === "boolean";
      case "number":
        return typeof value === "number";
      case "select":
      case "date":
      case "url":
      case "person":
        return typeof value === "string";
      case "relation":
        return !field.many && typeof value === "string";
      case "multi-select":
        return false;
      case "text":
        return typeof value === "string" || typeof value === "number";
    }
  }
  return typeof value === "string" || typeof value === "boolean" || typeof value === "number";
}

const onLinkTap: LinkTap = (href, kind) =>
  post("link", { href, ...(kind === "wikilink" ? { wikilink: true } : {}) });

/** Scrolls the note's matching heading (anchor or text, already URL-decoded) to the top; false when it has none. */
function scrollToHeading(container: HTMLElement, rawHeading: string): boolean {
  const nodes = Array.from(container.querySelectorAll(".markdown :is(h1, h2, h3, h4, h5, h6)"));
  const index = matchHeadingIndex(
    nodes.map((node) => node.textContent ?? ""),
    rawHeading,
  );
  if (index < 0) return false;
  nodes[index]!.scrollIntoView({ block: "start", behavior: "instant" });
  return true;
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function mountDocument(page: PageConfig) {
  const root = document.getElementById("editor");
  if (!root) throw new Error("Editor element missing");
  root.className = "page";
  // Text sizes are in rem, so Dynamic Type scales the whole page from here.
  document.documentElement.style.setProperty("--text-scale", String(page.textScale));
  if (page.touchSize !== undefined)
    document.documentElement.style.setProperty("--touch", `${page.touchSize}px`);
  // The heading the page stays on as images above it load, until a touch or the app scrolls it elsewhere.
  let following = page.heading;
  // A status-bar tap, from the app's page host: the page scrolls in this element, not the document.
  (window as Window & { __dohcScrollToTop?: () => void }).__dohcScrollToTop = () => {
    following = undefined;
    root.scrollTo({ top: 0, behavior: "instant" });
  };
  const icon = element("div", "icon");
  icon.hidden = true;
  const title = element("h1", "title", page.title);
  const propertyList = element("dl", "properties");
  propertyList.hidden = true;
  root.append(icon, title, propertyList);
  const body = element("div", "body");
  root.append(body);
  const images = page.images ? createPageImages(root) : null;
  if (images) window.addEventListener("pagehide", images.revokeAll, { once: true });
  const loadImage = images?.load;
  let propertiesEditable = page.propertiesEditable === true;
  let propertyFields: readonly FieldDefinition[] = page.propertyFields ?? [];
  let relationLabels: Readonly<Record<string, string>> = page.relationLabels ?? {};
  // The linked records the app found, which a relation's row opens even when it can't be edited.
  let linked: ReadonlySet<string> = new Set();
  let postedIds = "";
  const emptyLabel = page.emptyPropertyLabel ?? "—";
  let activeDoc: Y.Doc | null = null;
  // The static read owns its properties document. The live provider owns its own document.
  let readDoc: Y.Doc | null = null;
  const releaseRead = () => {
    readDoc?.destroy();
    readDoc = null;
  };
  window.addEventListener("pagehide", releaseRead, { once: true });
  const endEditing = () => {
    (document.activeElement as HTMLElement | null)?.blur();
    window.getSelection()?.removeAllRanges();
  };
  const renderProperties = (doc: Y.Doc | null) => {
    if (!doc) {
      title.textContent = page.title;
      icon.textContent = "";
      icon.hidden = true;
      propertyList.replaceChildren();
      propertyList.hidden = true;
      return;
    }
    const values = frontmatterMapValues(doc.getMap("frontmatter"));
    // Reserved metadata belongs above the body. Named Collection fields stay in the property list.
    const identity = (key: "title" | "icon") => {
      if (propertyFields.some((field) => field.name === key && field.type !== "button")) return "";
      const value = values[key];
      return typeof value === "boolean"
        ? String(value)
        : formatProperty(value, undefined, {}, "").trim();
    };
    title.textContent = identity("title") || page.title;
    icon.textContent = identity("icon");
    icon.hidden = !icon.textContent;
    const locked = frontmatterEditsRefused(doc);
    const seen = new Set<string>();
    const entries: Array<{ key: string; value: unknown; field: FieldDefinition | undefined }> = [];
    for (const field of propertyFields) {
      if (field.type === "button" || isHiddenPropertyKey(field.name, field) || seen.has(field.name))
        continue;
      seen.add(field.name);
      entries.push({
        key: field.name,
        value: Object.hasOwn(values, field.name) ? values[field.name] : null,
        field,
      });
    }
    for (const [key, value] of Object.entries(values)) {
      if (isHiddenPropertyKey(key, undefined) || seen.has(key)) continue;
      seen.add(key);
      entries.push({ key, value, field: undefined });
    }
    propertyList.replaceChildren();
    propertyList.hidden = entries.length === 0;
    const drawnIds = new Set<string>();
    for (const entry of entries) {
      const ids =
        entry.field?.type === "relation"
          ? (Array.isArray(entry.value) ? entry.value : [entry.value]).filter(
              (id): id is string => typeof id === "string" && id !== "",
            )
          : [];
      for (const id of ids) drawnIds.add(id);
      const editable =
        propertiesEditable && !locked && isEditablePropertyValue(entry.value, entry.field);
      const canTap = editable || ids.some((id) => linked.has(id));
      const shown = formatProperty(entry.value, entry.field, relationLabels, emptyLabel);
      const row = element("div", canTap ? "property opens" : "property");
      row.append(element("dt", "", entry.key), element("dd", "", shown));
      if (canTap) {
        row.setAttribute("role", "button");
        row.tabIndex = 0;
        row.setAttribute("aria-label", `${entry.key}: ${shown}`);
        const tap = () => {
          endEditing();
          post("propertyTap", {
            key: entry.key,
            value: entry.value ?? null,
            editable,
          });
        };
        row.addEventListener("click", tap);
        row.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            tap();
          }
        });
      }
      propertyList.append(row);
    }
    // The app looks up the records these link to, for their names and to open them.
    const ids = [...drawnIds].sort().join("\n");
    if (ids !== postedIds) {
      postedIds = ids;
      post("relationIds", { ids: [...drawnIds].sort() });
    }
  };
  (
    window as Window & { __dohcSetPropertiesEditable?: (v: boolean) => void }
  ).__dohcSetPropertiesEditable = (value) => {
    propertiesEditable = value;
    renderProperties(activeDoc);
  };
  (
    window as Window & {
      __dohcSetPropertyContext?: (ctx: {
        fields?: readonly FieldDefinition[];
        relationLabels?: Readonly<Record<string, string>>;
        linked?: readonly string[];
      }) => void;
    }
  ).__dohcSetPropertyContext = (ctx) => {
    if (ctx.fields !== undefined) propertyFields = ctx.fields;
    if (ctx.relationLabels !== undefined) relationLabels = ctx.relationLabels;
    if (ctx.linked !== undefined) linked = new Set(ctx.linked);
    renderProperties(activeDoc);
  };
  let revealCaret = () => {};
  let syncKeyboardLayout = () => {};
  const toolbar = createEditorToolbar({
    root,
    touchSize: page.touchSize ?? 48,
    onLayout: () => syncKeyboardLayout(),
    onCommand: () => requestAnimationFrame(revealCaret),
  });
  // Whether the body shows the note, not its source or nothing: only a note goes live.
  let showsNote = false;
  const showRead = (markdown: string) => {
    const app = window as Window & { __dohcCopyMarkdown?: () => void };
    delete app.__dohcCopyMarkdown;
    toolbar.detach();
    showsNote = false;
    releaseRead();
    body.replaceChildren();
    // Only the live session mounts an editor. A read needs the properties and the static body.
    const drawn = readNote(markdown);
    if (!drawn || !opensFormat(drawn.doc)) {
      activeDoc = null;
      renderProperties(null);
      if (drawn) {
        drawn.doc.destroy();
        return refuseFormat();
      }
      body.append(element("pre", "source", markdown));
      return;
    }
    readDoc = activeDoc = drawn.doc;
    showsNote = true;
    renderProperties(drawn.doc);
    app.__dohcCopyMarkdown = () => post("markdown", { markdown: copiedMarkdown(markdown) });
    renderReadOnlyBody(body, drawn.body, {
      label: page.title,
      onLinkTap,
      ...(loadImage ? { loadImage } : {}),
    });
  };
  showRead(page.markdown);
  (window as Window & { __dohcReplaceRead?: (markdown: string) => void }).__dohcReplaceRead =
    showRead;
  // The page opens at its heading once laid out, or once the live document shows if the read text lacked it, and
  // stays on it as images above it load. A touch first leaves the page where the person put it.
  let openingHeading = page.heading;
  const openAtHeading = () => {
    if (openingHeading && scrollToHeading(root, openingHeading)) openingHeading = undefined;
  };
  root.addEventListener(
    "pointerdown",
    () => {
      openingHeading = following = undefined;
    },
    { once: true },
  );
  requestAnimationFrame(openAtHeading);
  if (images)
    root.addEventListener("load", () => void (following && scrollToHeading(root, following)), {
      capture: true,
    });
  (window as Window & { __dohcScrollToHeading?: (heading: string) => void }).__dohcScrollToHeading =
    (heading) => {
      following = undefined;
      scrollToHeading(root, heading);
    };
  if (showsNote && page.live)
    followLive({
      body,
      label: page.title,
      onLinkTap,
      ...(loadImage ? { loadImage } : {}),
      onShown: openAtHeading,
      endEditing,
      toolbar,
      onPropertiesDoc(doc) {
        releaseRead();
        activeDoc = doc;
        renderProperties(doc);
      },
      getPropertyField: (key) => propertyFields.find((f) => f.name === key),
    });
  // Done in the header dismisses the keyboard.
  (window as Window & { __dohcEndEditing?: () => void }).__dohcEndEditing = endEditing;
  const keyboard = followCaretAboveKeyboard(toolbar);
  revealCaret = keyboard.reveal;
  syncKeyboardLayout = keyboard.syncLayout;
  // First text on screen: after the frame that paints it.
  requestAnimationFrame(() => setTimeout(() => post("painted"), 0));
}

// The page scrolls inside #editor, so the focus scroll in WebKit can't move it, and the app tells the page how
// much of it the keyboard covers. The page scrolls only when the caret would be hidden: when the keyboard comes up
// and while typing. A caret already in view leaves the page where it is.
function followCaretAboveKeyboard(toolbar: EditorToolbar) {
  let covered = 0;
  const keyboardTop = () => {
    // WebKit may already shrink the visual viewport for the keyboard; take whichever edge is higher, so the
    // keyboard is never counted twice.
    const viewport = window.visualViewport;
    return Math.min(
      document.documentElement.clientHeight - covered,
      viewport ? viewport.offsetTop + viewport.height : Number.POSITIVE_INFINITY,
    );
  };
  const keyboardInset = () => {
    if (covered === 0) return 0;
    return document.documentElement.clientHeight - keyboardTop();
  };
  const reveal = () => {
    if (covered === 0) return;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !document.activeElement?.closest(".markdown"))
      return;
    // WebKit gives a caret on an empty line a zero rect, so the line break after the caret is measured instead, or
    // an empty line's own element.
    let caret = selection.getRangeAt(0).getBoundingClientRect();
    const node = selection.focusNode;
    if (caret.height === 0 && node instanceof Element) {
      const after = node.childNodes[selection.focusOffset];
      if (after instanceof HTMLBRElement) caret = after.getBoundingClientRect();
      if (caret.height === 0 && node !== document.activeElement)
        caret = node.getBoundingClientRect();
    }
    const bottom = keyboardTop() - toolbar.height() - 12;
    if (caret.bottom > bottom)
      document.getElementById("editor")?.scrollBy(0, caret.bottom - bottom);
  };
  const syncLayout = () => {
    const editor = document.getElementById("editor");
    const barHeight = toolbar.height();
    if (editor)
      editor.style.paddingBottom =
        covered > 0 ? `max(40vh, ${keyboardInset() + barHeight + 48}px)` : "";
    reveal();
  };
  const syncViewport = () => {
    if (covered === 0) return;
    toolbar.setKeyboard(covered, keyboardInset());
    syncLayout();
  };
  (window as Window & { __dohcKeyboard?: (height: number) => void }).__dohcKeyboard = (height) => {
    covered = Number.isFinite(height) && height > 0 ? height : 0;
    toolbar.setKeyboard(covered, keyboardInset());
    syncLayout();
  };
  document.addEventListener("selectionchange", () => requestAnimationFrame(reveal));
  window.visualViewport?.addEventListener("resize", syncViewport);
  window.visualViewport?.addEventListener("scroll", syncViewport);
  return { reveal, syncLayout };
}

/** The note's properties and body to draw read-only, or null for Markdown a note can't hold. */
function readNote(markdown: string): ReturnType<typeof readNoteParts> | null {
  try {
    return readNoteParts(markdown, CURRENT_READING);
  } catch (error) {
    if (error instanceof NoteDoesNotFitError) return null;
    throw error;
  }
}

/** The Markdown Copy as Markdown gives for a note read from `markdown`, as the editor's document would write it. */
function copiedMarkdown(markdown: string): string {
  const doc = markdownToYDoc(markdown, CURRENT_READING);
  try {
    return yDocToMarkdown(doc);
  } finally {
    doc.destroy();
  }
}
