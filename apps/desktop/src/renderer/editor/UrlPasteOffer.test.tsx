// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import type { EditorView } from "@tiptap/pm/view";
import { UrlPasteOffer } from "./UrlPasteOffer";
import type { UrlPasteOfferState } from "./urlPaste";

afterEach(cleanup);

const OFFER: UrlPasteOfferState = {
  from: 1,
  to: 25,
  url: "https://example.com/trip",
  text: "https://example.com/trip",
  form: "link",
  chosen: false,
  anchors: null,
};

function renderOffer(offer: UrlPasteOfferState | null = OFFER) {
  const view = {
    coordsAtPos: () => ({ left: 40, top: 100, bottom: 118 }),
    focus: vi.fn(),
  } as unknown as EditorView;
  const props = {
    view,
    rowRef: createRef<HTMLDivElement>(),
    onChoose: vi.fn(),
    onUndo: vi.fn(),
    onDismiss: vi.fn(),
  };
  const result = render(
    <>
      <button type="button">elsewhere</button>
      <UrlPasteOffer offer={offer} {...props} />
    </>,
  );
  return {
    ...props,
    rerender: (next: UrlPasteOfferState | null) =>
      result.rerender(
        <>
          <button type="button">elsewhere</button>
          <UrlPasteOffer offer={next} {...props} />
        </>,
      ),
  };
}

describe("URL paste offer row", () => {
  it("offers both forms with the current one pressed, and never takes focus", () => {
    renderOffer();
    expect(screen.getByTestId("url-paste-link").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("url-paste-plain").getAttribute("aria-pressed")).toBe("false");
    expect(document.activeElement).toBe(document.body);
  });

  it("is dismissed by Escape, which returns focus to the editor", () => {
    const { onDismiss, view } = renderOffer();
    screen.getByTestId("url-paste-link").focus();
    fireEvent.keyDown(screen.getByTestId("url-paste-link"), { key: "Escape" });
    expect(onDismiss).toHaveBeenCalled();
    expect(view.focus).toHaveBeenCalledOnce();
  });

  it("returns focus to the editor after Undo from the keyboard", () => {
    const { onUndo, view } = renderOffer({ ...OFFER, form: "plain", chosen: true });
    screen.getByTestId("url-paste-undo").focus();
    fireEvent.click(screen.getByTestId("url-paste-undo"));
    expect(onUndo).toHaveBeenCalledOnce();
    expect(view.focus).toHaveBeenCalledOnce();
  });
});
