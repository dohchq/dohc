// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { bridge } from "../bridge";
import { normalizeLinkUrl } from "../linkActivation";
import * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { BodySequence } from "@dohc/ydoc-projection/body-sequence-tiptap";
import * as bodySequenceEditor from "@dohc/ydoc-projection/body-sequence-editor";
import { bodySequencePositions } from "./collabPositions";
import {
  CLOSED_LINK_MENU_STATE,
  makeLinkMenuPlugin,
  computeLinkMenuState,
  applyLinkMenu,
  removeLinkMenu,
} from "./linkMenu";

vi.mock("../bridge", () => ({ bridge: vi.fn() }));

function makeEditor(content: string): Editor {
  return new Editor({
    extensions: [StarterKit.configure({ link: { openOnClick: false, linkOnPaste: false } })],
    content,
  });
}

// Plugin props are typed with `this: Plugin` — call through `.call` so a
// bare `plugin.props.handleX?.(...)` doesn't trip the `this` type check.
type LinkPlugin = ReturnType<typeof makeLinkMenuPlugin>;

function callHandleClick(
  plugin: LinkPlugin,
  view: Parameters<NonNullable<LinkPlugin["props"]["handleClick"]>>[0],
  event: MouseEvent,
): boolean | void | undefined {
  return plugin.props.handleClick?.call(plugin, view, 1, event);
}

function callHandleDomClick(
  plugin: LinkPlugin,
  view: Parameters<NonNullable<LinkPlugin["props"]["handleClick"]>>[0],
  event: MouseEvent,
): boolean | void | undefined {
  return plugin.props.handleDOMEvents?.click?.call(plugin, view, event as PointerEvent);
}

/** openLinkExternally asks the confirm gate before it reaches the bridge, so
 *  the open lands a microtask after the click handler returns. Await this
 *  before asserting that the bridge was — or was not — called. */
async function flushExternalOpen(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("a link menu in a live note", () => {
  it.each(["apply", "remove", "insert", "replace"])("tracks the original text for %s", (action) => {
    const ydoc = markdownToYDoc("one two");
    const peer = new Y.Doc();
    const sequence = peer.getText("sequence");
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
    peer.on("update", (update: Uint8Array) => Y.applyUpdate(ydoc, update));
    const editor = new Editor({
      extensions: [
        StarterKit.configure({
          trailingNode: false,
          undoRedo: false,
          link: { openOnClick: false, linkOnPaste: false },
        }),
        BodySequence.configure({
          sequence: ydoc.getText("sequence"),
          containers: ydoc.getMap("containers"),
        }),
      ],
    });
    try {
      const positions = bodySequencePositions(ydoc, { BodySequence, editor: bodySequenceEditor });
      if (action === "remove")
        editor
          .chain()
          .setTextSelection({ from: 5, to: 8 })
          .setLink({ href: "https://example.com" })
          .run();
      const menu = computeLinkMenuState(
        editor.view,
        { from: 5, to: action === "insert" ? 5 : 8 },
        positions,
      );
      if (!menu.open) throw new Error("No link menu");
      let offset = 0;
      for (const { insert } of sequence.toDelta()) {
        if (typeof insert === "string" && insert.includes("one two")) break;
        offset += typeof insert === "string" ? insert.length : 1;
      }
      if (action === "replace") {
        peer.transact(() => {
          sequence.delete(offset + 4, 3);
          sequence.insert(offset + 4, "two");
        });
        applyLinkMenu(editor, menu, "https://example.com");
        expect(editor.getHTML()).toBe("<p>one two</p>");
        return;
      }
      sequence.insert(offset, "new ");
      expect(editor.getText()).toBe("new one two");
      if (action === "remove") {
        expect(editor.getHTML()).toContain("two</a>");
        removeLinkMenu(editor, menu);
        expect(editor.getHTML()).toBe("<p>new one two</p>");
      } else {
        expect(applyLinkMenu(editor, menu, "https://example.com")).toBe(true);
        expect(editor.getHTML()).toContain("new one <a ");
        expect(editor.getHTML()).toContain(action === "insert" ? "</a>two" : "two</a>");
      }
    } finally {
      editor.destroy();
      ydoc.destroy();
      peer.destroy();
    }
  });
});

describe("normalizeLinkUrl", () => {
  it("refuses dangerous or unrecognized declared schemes", () => {
    expect(normalizeLinkUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeLinkUrl("data:text/html,evil")).toBeNull();
    expect(normalizeLinkUrl("ftp://example.com")).toBeNull();
    expect(normalizeLinkUrl("tel:+15555555555")).toBeNull();
  });
});

describe("makeLinkMenuPlugin: click", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("blocks unsafe read-only link schemes without calling either navigation path", async () => {
    const openWorkspaceLink = vi.fn();
    const openExternalUrl = vi.fn().mockResolvedValue(undefined);
    vi.mocked(bridge).mockReturnValue({
      openExternalUrl,
    } as any);

    // Tiptap strips this scheme while parsing normal document input. Use a
    // crafted DOM target to pin the event-boundary defense too: no malformed
    // or injected anchor may fall through to Electron's default navigation.
    const editor = makeEditor("<p>bad</p>");
    editor.setEditable(false);
    const plugin = makeLinkMenuPlugin({
      stateRef: { current: CLOSED_LINK_MENU_STATE },
      setState: vi.fn(),
      openWorkspaceLink,
    });
    const anchor = document.createElement("a");
    anchor.setAttribute("href", "javascript:alert(1)?mode=preview#risks");
    anchor.textContent = "bad";
    editor.view.dom.append(anchor);
    const event = {
      target: anchor,
      metaKey: false,
      ctrlKey: false,
      preventDefault: vi.fn(),
    } as unknown as MouseEvent;

    expect(callHandleDomClick(plugin, editor.view, event)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(openWorkspaceLink).not.toHaveBeenCalled();
    await flushExternalOpen();
    expect(openExternalUrl).not.toHaveBeenCalled();
    editor.destroy();
  });
});

// A page link is relative: it names a file beside the page, as Markdown does.
const PAGE_LINKS = [
  ["a name with an escaped space", "road%20map.md", { path: "./road map.md" }],
  ["a ../ path with a heading", "../plan.md#goals", { path: "../plan.md", rawFragment: "goals" }],
] as const;

describe("page links in an editable page", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function stubBridge() {
    const openExternalUrl = vi.fn().mockResolvedValue(undefined);
    vi.mocked(bridge).mockReturnValue({ openExternalUrl } as any);
    return openExternalUrl;
  }

  it.each(PAGE_LINKS)("Ctrl+click on %s opens the page in dohc", async (_label, href, target) => {
    const openExternalUrl = stubBridge();
    const openWorkspaceLink = vi.fn();
    const editor = makeEditor("<p>page</p>");
    const plugin = makeLinkMenuPlugin({
      stateRef: { current: CLOSED_LINK_MENU_STATE },
      setState: vi.fn(),
      openWorkspaceLink,
    });
    const anchor = document.createElement("a");
    anchor.setAttribute("href", href);
    editor.view.dom.append(anchor);
    const event = {
      target: anchor,
      button: 0,
      detail: 1,
      ctrlKey: true,
      metaKey: false,
      preventDefault: vi.fn(),
    } as unknown as MouseEvent;

    expect(callHandleClick(plugin, editor.view, event)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(openWorkspaceLink).toHaveBeenCalledWith(target);
    await flushExternalOpen();
    expect(openExternalUrl).not.toHaveBeenCalled();
    editor.destroy();
  });
});
