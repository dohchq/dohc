// A page in the app's web view: icon, title, properties and body in one scroll, so the caret stays above the
// keyboard without the app coordinating two scroll views. The app passes the page in `window.__dohcPage`.
import {
  RECORD_ID_FRONTMATTER_KEY,
  type FieldDefinition,
} from "@dohc/workspace-contracts/collection";
import {
  markdownToYDoc,
  NoteDoesNotFitError,
  readNote as readNoteParts,
  yDocToMarkdown,
} from "@dohc/ydoc-projection";
import { mountLiveBodyEditor, renderReadOnlyBody } from "@dohc/ydoc-projection/browser-editor";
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

export interface PageProperty {
  readonly name: string;
  readonly value: string;
  readonly opens?: boolean;
}
export interface PageConfig {
  readonly title: string;
  readonly icon?: string;
  readonly properties: readonly PageProperty[];
  readonly propertyFields?: readonly FieldDefinition[];
  readonly propertiesEditable?: boolean;
  readonly relationLabels?: Readonly<Record<string, string>>;
  readonly emptyPropertyLabel?: string;
  readonly markdown: string;
  /** Over the 2 MiB limit: the start shows as plain text, read-only. */
  readonly large: boolean;
  readonly editable: boolean;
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
  /** Design review only: type a sentence and report keystroke-to-paint. */
  readonly autotype?: boolean;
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

const onLinkTap = (href: string) => post("link", { href });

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
  // A large file shows only its start as text, as the desktop's truncated view does: no title or properties.
  if (page.icon && !page.large) root.append(element("div", "icon", page.icon));
  if (!page.large) root.append(element("h1", "title", page.title));
  let propertyList: HTMLDListElement | null = null;
  if (page.properties.length > 0 && !page.large) {
    const list = element("dl", "properties");
    for (const property of page.properties) {
      const row = element("div", property.opens ? "property opens" : "property");
      row.append(element("dt", "", property.name), element("dd", "", property.value));
      list.append(row);
    }
    root.append(list);
  } else if (!page.large) {
    propertyList = element("dl", "properties");
    propertyList.hidden = true;
    root.append(propertyList);
  }
  const body = element("div", "body");
  root.append(body);
  const images = page.images ? createPageImages(root) : null;
  if (images) window.addEventListener("pagehide", images.revokeAll, { once: true });
  const loadImage = images?.load;
  let editable = page.editable;
  let propertiesEditable = page.propertiesEditable === true;
  let propertyFields: readonly FieldDefinition[] = page.propertyFields ?? [];
  let relationLabels: Readonly<Record<string, string>> = page.relationLabels ?? {};
  // The linked records the app found, which a relation's row opens even when it can't be edited.
  let linked: ReadonlySet<string> = new Set();
  let postedIds = "";
  const emptyLabel = page.emptyPropertyLabel ?? "—";
  let activeDoc: Y.Doc | null = null;
  let activeLive = false;
  let typed: readonly number[] = [];
  const endEditing = () => {
    (document.activeElement as HTMLElement | null)?.blur();
    window.getSelection()?.removeAllRanges();
  };
  const renderProperties = (doc: Y.Doc | null) => {
    if (!propertyList) return;
    if (!doc) {
      propertyList.replaceChildren();
      propertyList.hidden = true;
      return;
    }
    const values = frontmatterMapValues(doc.getMap("frontmatter"));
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
            live: activeLive,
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
  // Keystroke to paint: from the browser's `beforeinput` to the frame that shows it. The listener is on the page,
  // not the body, which the live editor replaces.
  const samples: number[] = [];
  let pending: number | null = null;
  root.addEventListener(
    "beforeinput",
    () => {
      pending ??= performance.now();
    },
    { capture: true },
  );
  const timeEdit = () => {
    const started = pending;
    pending = null;
    if (started !== null)
      requestAnimationFrame(() => setTimeout(() => samples.push(performance.now() - started), 0));
  };
  let revealCaret = () => {};
  let syncKeyboardLayout = () => {};
  const toolbar = createEditorToolbar({
    root,
    onLayout: () => syncKeyboardLayout(),
    onCommand: () => requestAnimationFrame(revealCaret),
  });
  let readOnly: ReturnType<typeof mountLiveBodyEditor> | null = null;
  // Whether the body shows the note, not its source or nothing: only a note goes live.
  let showsNote = false;
  let shownMarkdown = page.markdown;
  // Where the time to first text goes, reported with "painted": reading the Markdown, drawing the body, then the frame
  // that shows it.
  const phases = { parse: 0, mount: 0 };
  const showRead = (markdown: string) => {
    const app = window as Window & {
      __dohcCopyMarkdown?: () => void;
      __dohcSetEditable?: (value: boolean) => void;
    };
    delete app.__dohcCopyMarkdown;
    delete app.__dohcSetEditable;
    toolbar.detach();
    readOnly?.destroy();
    readOnly = null;
    showsNote = false;
    shownMarkdown = markdown;
    body.replaceChildren();
    const started = performance.now();
    // A page that can't be edited here draws its body without writing it into a Y.Doc or mounting an editor:
    // readNote keeps a properties-only Y.Doc for fit and frontmatter-edit checks; a live page's editor comes
    // with its live document (live.ts), and any other's when editing turns on.
    const drawn = page.large
      ? null
      : editable && !page.live
        ? editorNote(markdown)
        : readNote(markdown);
    const parsed = performance.now();
    phases.parse = parsed - started;
    if (drawn === null) {
      activeDoc = null;
      activeLive = false;
      renderProperties(null);
      body.append(element("pre", "source", markdown));
      phases.mount = performance.now() - parsed;
      return;
    }
    if (!opensFormat(drawn.doc)) return refuseFormat();
    activeDoc = drawn.doc;
    activeLive = false;
    showsNote = true;
    renderProperties(drawn.doc);
    // The app turns editing off when the page goes read-only (offline, deleted, access ended), and on again. A page
    // drawn without an editor gets one when editing turns on.
    app.__dohcSetEditable = (value) => {
      editable = value;
      if (editable && !readOnly && !page.live) return showRead(shownMarkdown);
      readOnly?.refresh();
      toolbar.refresh();
    };
    if (drawn.body) {
      // Nobody can edit the page while it shows this way, so its Markdown is the text it was read from.
      app.__dohcCopyMarkdown = () => post("markdown", { markdown: copiedMarkdown(markdown) });
      renderReadOnlyBody(body, drawn.body, {
        label: page.title,
        onLinkTap,
        ...(loadImage ? { loadImage } : {}),
      });
      phases.mount = performance.now() - parsed;
      return;
    }
    const doc = drawn.doc;
    // Copy as Markdown copies the page as it is now, with the person's edits.
    app.__dohcCopyMarkdown = () => post("markdown", { markdown: yDocToMarkdown(doc) });
    readOnly = mountLiveBodyEditor(body, {
      doc,
      label: page.title,
      onLinkTap,
      ...(loadImage ? { loadImage } : {}),
      canEdit: () => editable,
      edit(change) {
        change();
        timeEdit();
        return true;
      },
    });
    if (!page.live) toolbar.attach(readOnly, () => editable);
    phases.mount = performance.now() - parsed;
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
  if (showsNote) {
    if (page.live)
      followLive({
        body,
        readOnly: { destroy: () => readOnly?.destroy() },
        label: page.title,
        onLinkTap,
        ...(loadImage ? { loadImage } : {}),
        onShown: openAtHeading,
        endEditing,
        toolbar,
        onPropertiesDoc(doc) {
          activeDoc = doc;
          activeLive = doc !== null;
          renderProperties(doc);
        },
        getPropertyField: (key) => propertyFields.find((f) => f.name === key),
        onEdit: timeEdit,
      });
    // Design review only: type a sentence at the end of the page, then report keystroke-to-paint.
    if (page.autotype) autotype(body, samples);
    typed = samples;
  }
  // "Done" in the app's header ends editing: the caret goes, and with it the keyboard.
  (window as Window & { __dohcEndEditing?: () => void }).__dohcEndEditing = () => {
    endEditing();
    // Typing done through the keyboard reports its keystroke-to-paint times when editing ends.
    if (typed.length > 0) post("typing", typingSummary(typed));
  };
  const keyboard = followCaretAboveKeyboard(toolbar);
  revealCaret = keyboard.reveal;
  syncKeyboardLayout = keyboard.syncLayout;
  // First text on screen: after the frame that paints it.
  const drawn = performance.now();
  requestAnimationFrame(() =>
    setTimeout(
      () =>
        post("painted", {
          at: Date.now(),
          phases: {
            parse: Math.round(phases.parse),
            mount: Math.round(phases.mount),
            paint: Math.round(performance.now() - drawn),
          },
        }),
      0,
    ),
  );
}

function typingSummary(samples: readonly number[]) {
  const sorted = [...samples].sort((x, y) => x - y);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  return { count: sorted.length, median: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? 0 };
}

function autotype(body: HTMLElement, samples: number[]) {
  const paragraphs = body.querySelectorAll("p");
  const paragraph = paragraphs[paragraphs.length - 1];
  if (!paragraph) return;
  setTimeout(() => {
    (body.querySelector(".markdown") as HTMLElement | null)?.focus();
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    range.collapse(false);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    paragraph.scrollIntoView({ block: "center" });
    const text = " Typed on the phone to time each keystroke.";
    let index = 0;
    const timer = setInterval(() => {
      if (index < text.length) {
        document.execCommand("insertText", false, text[index++]);
        return;
      }
      clearInterval(timer);
      requestAnimationFrame(() => setTimeout(() => post("typing", typingSummary(samples)), 0));
    }, 80);
  }, 600);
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
    const clientHeight = document.documentElement.clientHeight;
    return clientHeight > 0 ? Math.max(covered, clientHeight - keyboardTop()) : covered;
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

const READING = { linkSpelling: true, literalPunctuation: true } as const;

/** The note's properties and body to draw read-only, or null for Markdown a note can't hold. */
function readNote(markdown: string): ReturnType<typeof readNoteParts> | null {
  try {
    return readNoteParts(markdown, READING);
  } catch (error) {
    if (error instanceof NoteDoesNotFitError) return null;
    throw error;
  }
}

/** The note as a document an editor edits, or null for Markdown a note can't hold. */
function editorNote(markdown: string): { readonly doc: Y.Doc; readonly body?: undefined } | null {
  try {
    return { doc: markdownToYDoc(markdown, READING) };
  } catch (error) {
    if (error instanceof NoteDoesNotFitError) return null;
    throw error;
  }
}

/** The Markdown Copy as Markdown gives for a note read from `markdown`, as the editor's document would write it. */
function copiedMarkdown(markdown: string): string {
  const doc = markdownToYDoc(markdown, READING);
  try {
    return yDocToMarkdown(doc);
  } finally {
    doc.destroy();
  }
}
