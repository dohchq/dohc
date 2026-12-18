// @vitest-environment jsdom
import { EditorState } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { describe, expect, it } from "vitest";
import { makeCommentHighlightPlugin, setCommentAnchors } from "./commentHighlights";
import { doc, paragraph } from "./testDocs";

describe("comment highlights", () => {
  it("opens every comment whose passage holds the clicked text, and not a neighbour's", () => {
    const opened: string[][] = [];
    const clicking = makeCommentHighlightPlugin({
      anchors: () => [],
      onOpen: (threadIds) => opened.push(threadIds),
    });
    const view = new EditorView(document.createElement("div"), {
      state: EditorState.create({
        doc: doc(paragraph("Ship the plan on Monday")),
        plugins: [clicking],
      }),
    });
    view.dispatch(
      setCommentAnchors(view.state, [
        { threadId: "a", quote: "the plan" },
        { threadId: "b", quote: "plan on" },
      ]),
    );
    const spans = [...view.dom.querySelectorAll("[data-comment-thread]")];
    expect(spans.map((span) => span.textContent)).toEqual(["the ", "plan", " on"]);
    for (const [span, pos] of [
      [0, 6],
      [1, 14],
      [1, 10],
      [2, 14],
    ] as const)
      clicking.props.handleClick!.call(clicking, view, pos, {
        target: spans[span],
      } as unknown as MouseEvent);
    expect(opened).toEqual([["a"], ["a", "b"], ["a", "b"], ["b"]]);
    view.destroy();
  });

  it("reports each comment's place in reading order, and which passages the Page lacks", () => {
    const reports: Array<Array<[string, number | null]> | undefined> = [];
    // The editor hands the plugin its current comments, then asks it to paint them.
    let anchors: Array<{ threadId: string; quote: string }> = [];
    const view = new EditorView(document.createElement("div"), {
      state: EditorState.create({
        doc: doc(paragraph("Ship the plan"), paragraph("on Monday")),
        plugins: [
          makeCommentHighlightPlugin({
            anchors: () => anchors,
            onOpen: () => undefined,
            onPlaced: (places) => reports.push(places && [...places]),
          }),
        ],
      }),
    });
    anchors = [
      { threadId: "late", quote: "Monday" },
      { threadId: "gone", quote: "Friday" },
      { threadId: "early", quote: "the plan" },
    ];
    view.dispatch(setCommentAnchors(view.state, anchors));
    expect(reports.at(-1)).toEqual([
      ["late", 1],
      ["gone", null],
      ["early", 0],
    ]);
    view.destroy();
    expect(reports.at(-1)).toBeUndefined();
  });
});
