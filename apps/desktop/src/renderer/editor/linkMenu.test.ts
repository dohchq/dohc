// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { bridge } from "../bridge";
import { normalizeLinkUrl } from "../linkActivation";
import {
  applyLinkMenu,
  CLOSED_LINK_MENU_STATE,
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
