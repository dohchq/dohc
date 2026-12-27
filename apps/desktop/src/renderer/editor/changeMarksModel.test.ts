import { expect, it } from "vitest";
import { computeBlockChangeMarks, resolveLiveBlockPositions } from "./changeMarksModel";
import { doc, noteEditorDoc, paragraph } from "./testDocs";

function addedMarks(markdown: string) {
  return computeBlockChangeMarks("note.md", "", markdown, {
    id: "change",
    versionId: "main",
    path: "note.md",
    recordedAtMs: 100,
    operation: "write",
    origin: "local-file",
    momentOrder: 0,
    agentAuthorName: "Nova",
  });
}

it("resolves duplicates only when earlier direct claims leave one unclaimed match", () => {
  const marks = addedMarks("A\n\nA\n\nA\n\nA\n\nA\n\nA");
  const live = doc(...["A", "B", "A", "B", "A", "B"].map((text) => paragraph(text)));

  // marks[1] is ambiguous. marks[2] claims its own block, leaving just the last A for marks[3].
  // Neither a direct match nor a fallback can claim that block again.
  expect(resolveLiveBlockPositions(live, marks)).toEqual([
    { mark: marks[0], pos: 0 },
    { mark: marks[2], pos: 6 },
    { mark: marks[3], pos: 12 },
  ]);
});

it("matches shifted blocks by type and normalized text, with empty anchors only at their index", () => {
  const marks = addedMarks("A B\n\n***");
  const aligned = noteEditorDoc("A B\n\n***");
  expect(resolveLiveBlockPositions(aligned, marks)).toEqual([
    { mark: marks[0], pos: 0 },
    { mark: marks[1], pos: aligned.firstChild!.nodeSize },
  ]);
  const shifted = noteEditorDoc("# AB\n\nAB\n\n***");
  expect(resolveLiveBlockPositions(shifted, marks)).toEqual([
    { mark: marks[0], pos: shifted.firstChild!.nodeSize },
  ]);
});
