// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { bridge } from "../bridge";
import { closeTopMenu } from "../ui/useDismiss";
import { normalizeLinkUrl } from "../linkActivation";
import {
  applyLinkMenu,
  CLOSED_LINK_MENU_STATE,
  LinkMenu,
  makeLinkMenuPlugin,
  type LinkMenuState,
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

describe("normalizeLinkUrl", () => {
  it("refuses dangerous or unrecognized declared schemes", () => {
    expect(normalizeLinkUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeLinkUrl("data:text/html,evil")).toBeNull();
    expect(normalizeLinkUrl("ftp://example.com")).toBeNull();
    expect(normalizeLinkUrl("tel:+15555555555")).toBeNull();
  });
});

describe("applyLinkMenu / removeLinkMenu (real Editor instance)", () => {
  it("rejects invalid input without mutating the document", () => {
    const editor = makeEditor("<p>hello world</p>");
    const before = editor.getHTML();
    const state: LinkMenuState = {
      open: true,
      from: 1,
      to: 6,
      url: "",
      hasLink: false,
      x: 0,
      y: 0,
      maxHeight: 0,
      placement: "below",
    };

    expect(applyLinkMenu(editor, state, "javascript:alert(1)")).toBe(false);
    expect(editor.getHTML()).toBe(before);
    editor.destroy();
  });
});

describe("makeLinkMenuPlugin: click", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["raw", "//example.com/path", "https://example.com/path"],
    ["encoded prefix", "%2F%2Fexample.com/path", "https://example.com/path"],
    [
      "encoded path with raw query and fragment",
      "%2F%2Fexample.com%2Fpath?mode=preview#risks",
      "https://example.com/path?mode=preview#risks",
    ],
    [
      "encoded path with an encoded raw query value",
      "%2F%2Fexample.com%2Fpath?next=a%26admin%3Dtrue#risks",
      "https://example.com/path?next=a%26admin%3Dtrue#risks",
    ],
    [
      "encoded path, query, and fragment",
      "%2F%2Fexample.com%2Fpath%3Fmode%3Dpreview%23risks",
      "https://example.com/path?mode=preview#risks",
    ],
    [
      "encoded path, query, fragment, and escaped query value",
      "%2F%2Fexample.com%2Fpath%3Fnext%3Da%2526admin%253Dtrue%23risks",
      "https://example.com/path?next=a%26admin%3Dtrue#risks",
    ],
  ])("opens a %s network-path read-only URL externally", async (_label, href, expected) => {
    const openWorkspaceLink = vi.fn();
    const openExternalUrl = vi.fn().mockResolvedValue(undefined);
    vi.mocked(bridge).mockReturnValue({
      openExternalUrl,
    } as any);

    const editor = makeEditor("<p>network path</p>");
    editor.setEditable(false);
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
      preventDefault: vi.fn(),
    } as unknown as MouseEvent;

    expect(callHandleDomClick(plugin, editor.view, event)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalled();
    await flushExternalOpen();
    expect(openExternalUrl).toHaveBeenCalledWith({
      url: expected,
    });
    expect(openWorkspaceLink).not.toHaveBeenCalled();
    editor.destroy();
  });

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
  ["a bare name", "plan.md", { path: "./plan.md" }],
  ["a name with an escaped space", "road%20map.md", { path: "./road map.md" }],
  ["an angle-bracket name with a space", "road map.md", { path: "./road map.md" }],
  ["a ./ path with a heading", "./plan.md#goals", { path: "./plan.md", rawFragment: "goals" }],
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

  function openMenu(url: string, openWorkspaceLink = vi.fn()) {
    const editor = makeEditor("<p>the plan</p>");
    editor.chain().setTextSelection({ from: 1, to: 9 }).setLink({ href: url }).run();
    const onDismiss = vi.fn();
    const state: LinkMenuState = {
      open: true,
      from: 1,
      to: 9,
      url,
      hasLink: true,
      x: 0,
      y: 0,
      maxHeight: 200,
      placement: "below",
    };
    render(createElement(LinkMenu, { editor, state, onDismiss, openWorkspaceLink }));
    return { editor, onDismiss, openWorkspaceLink };
  }

  it.each(PAGE_LINKS)(
    "the menu's Open on %s opens the page in dohc",
    async (_label, href, target) => {
      const openExternalUrl = stubBridge();
      const { editor, onDismiss, openWorkspaceLink } = openMenu(href);

      const open = screen.getByRole("button", { name: "Open link" });
      expect(open).toHaveProperty("disabled", false);
      fireEvent.click(open);

      expect(openWorkspaceLink).toHaveBeenCalledWith(target);
      expect(onDismiss).toHaveBeenCalled();
      await flushExternalOpen();
      expect(openExternalUrl).not.toHaveBeenCalled();
      editor.destroy();
    },
  );

  it("the menu's Open on a typed web address still leaves dohc", async () => {
    const openExternalUrl = stubBridge();
    const { editor, openWorkspaceLink } = openMenu("plan.md");

    fireEvent.change(screen.getByPlaceholderText("Paste or type a URL"), {
      target: { value: "example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Open link" }));

    await flushExternalOpen();
    expect(openExternalUrl).toHaveBeenCalledWith({ url: "https://example.com/" });
    expect(openWorkspaceLink).not.toHaveBeenCalled();
    editor.destroy();
  });

  function linkHref(editor: Editor): unknown {
    return editor.state.doc.nodeAt(1)?.marks.find((mark) => mark.type.name === "link")?.attrs.href;
  }

  it.each(PAGE_LINKS)("Enter in the menu keeps %s as written", (_label, href) => {
    stubBridge();
    const { editor, onDismiss } = openMenu(href);
    expect(linkHref(editor)).toBe(href);

    fireEvent.keyDown(screen.getByPlaceholderText("Paste or type a URL"), { key: "Enter" });

    expect(linkHref(editor)).toBe(href);
    expect(screen.queryByText("Enter a valid web or email link.")).toBeNull();
    expect(onDismiss).toHaveBeenCalled();
    editor.destroy();
  });

  it.each(PAGE_LINKS)("Copy URL copies %s as written", async (_label, href) => {
    stubBridge();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { editor } = openMenu(href);

    fireEvent.click(screen.getByRole("button", { name: "Copy URL" }));

    expect(writeText).toHaveBeenCalledWith(href);
    editor.destroy();
    Reflect.deleteProperty(navigator, "clipboard");
  });
});

describe("LinkMenu — ⌘W", () => {
  afterEach(() => cleanup());

  it("closes the menu and gives the keys back to the note, as Escape does", () => {
    const element = document.body.appendChild(document.createElement("div"));
    const editor = new Editor({
      element,
      extensions: [StarterKit.configure({ link: { openOnClick: false, linkOnPaste: false } })],
      content: "<p>the plan</p>",
    });
    const onDismiss = vi.fn();
    const state: LinkMenuState = {
      open: true,
      from: 1,
      to: 9,
      url: "",
      hasLink: false,
      x: 0,
      y: 0,
      maxHeight: 140,
      placement: "below",
    };
    const { container } = render(
      createElement(LinkMenu, { editor, state, onDismiss, openWorkspaceLink: vi.fn() }),
    );
    const input = container.querySelector("input")!;
    input.focus();

    expect(closeTopMenu()).toBe(true);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(editor.view.dom);
    editor.destroy();
    element.remove();
  });
});

describe("LinkMenu — a scroll around the link", () => {
  afterEach(() => cleanup());

  it("follows the link a scroll keeps on screen, and closes when a scroll hides it", () => {
    const editor = makeEditor("<p>the plan</p>");
    const at = (top: number) => ({ left: 40, right: 40, top, bottom: top + 16 });
    let caret = at(300);
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation(() => caret);
    const onDismiss = vi.fn();
    const state: LinkMenuState = {
      open: true,
      from: 1,
      to: 9,
      url: "",
      hasLink: false,
      x: 40,
      y: 322,
      maxHeight: 140,
      placement: "below",
    };
    const { container } = render(
      createElement(LinkMenu, { editor, state, onDismiss, openWorkspaceLink: vi.fn() }),
    );
    const menu = () => container.querySelector<HTMLElement>(".dohc-link-menu")!;
    expect(menu().style.top).toBe("322px");

    caret = at(200);
    act(() => void document.body.dispatchEvent(new Event("scroll")));
    expect(onDismiss).not.toHaveBeenCalled();
    expect(menu().style.top).toBe("222px");

    caret = at(-100);
    act(() => void document.body.dispatchEvent(new Event("scroll")));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    editor.destroy();
  });

  it("gives the keys back to the note when a scroll closes it, so the next click lands", () => {
    const element = document.body.appendChild(document.createElement("div"));
    const editor = new Editor({
      element,
      extensions: [StarterKit.configure({ link: { openOnClick: false, linkOnPaste: false } })],
      content: "<p>the plan</p>",
    });
    let caret = { left: 40, right: 40, top: 300, bottom: 316 };
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation(() => caret);
    const onDismiss = vi.fn();
    const state: LinkMenuState = {
      open: true,
      from: 1,
      to: 9,
      url: "",
      hasLink: false,
      x: 40,
      y: 322,
      maxHeight: 140,
      placement: "below",
    };
    const { container } = render(
      createElement(LinkMenu, { editor, state, onDismiss, openWorkspaceLink: vi.fn() }),
    );
    container.querySelector("input")!.focus();

    caret = { left: 40, right: 40, top: -100, bottom: -84 };
    act(() => void document.body.dispatchEvent(new Event("scroll")));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(editor.view.dom);
    editor.destroy();
    element.remove();
  });
});
