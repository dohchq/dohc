import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import { describe, expect, it } from "vitest";
import {
  changedElsewhere,
  collectDelta,
  draftOf,
  serverRevisions,
  snapshot,
  withDraft,
} from "./sketchDelta";

const element = (id: string, version: number, more: Partial<ElementSnapshot> = {}) =>
  ({
    id,
    type: "freedraw",
    version,
    versionNonce: 7,
    isDeleted: false,
    ...more,
  }) as ElementSnapshot;
/** The draft of `now`, drawn over `server`. */
const drawn = (now: ElementSnapshot[], server: ElementSnapshot[]) =>
  draftOf(collectDelta(now, snapshot(server)), serverRevisions(server), null);

describe("a sketch's unsaved changes", () => {
  const server = [element("a", 1, { index: "a0" }), element("b", 1, { index: "a2" })];
  const mine = drawn(
    [
      server[0]!,
      element("b", 2, { index: "a2", isDeleted: true }),
      element("c", 3, { index: "a1" }),
    ],
    server,
  );

  it("hold only what changed, and where each change started", () => {
    expect(mine.elements.map((e) => e.id)).toEqual(["b", "c"]);
    expect(mine.base).toEqual({ b: JSON.stringify(["b", 1, 7]), c: null });
  });

  it("go back over the server's elements in the canvas's order", () => {
    const shown = withDraft(server, mine);
    expect(shown.map((e) => e.id)).toEqual(["a", "c", "b"]);
    expect(shown[2]?.isDeleted).toBe(true);
    expect(withDraft(server, null)).toBe(server);
  });

  it("give way where someone else's element took the same place", () => {
    const [first, theirs] = [server[0]!, element("z", 1, { index: "a1" })];
    expect(withDraft([first, theirs, server[1]!], mine).map((e) => e.id)).toEqual([
      "a",
      "z",
      "c",
      "b",
    ]);
  });

  it.each([
    ["nobody else changed them", server, 0],
    ["someone changed another element", [element("a", 2), server[1]!], 0],
    ["someone changed one of them", [server[0]!, element("b", 5)], 1],
    ["the new one was saved without this phone hearing so", [...server, element("c", 3)], 0],
    ["the new one was saved and then changed", [...server, element("c", 9)], 1],
    ["the deleted one is gone from the server too", [server[0]!], 0],
  ])("count what changed elsewhere when %s", (_case, now, count) => {
    expect(changedElsewhere(mine, serverRevisions(now))).toHaveLength(count);
  });

  it("count an edited element that was deleted elsewhere", () => {
    const edited = drawn([element("a", 2)], server);
    expect(changedElsewhere(edited, serverRevisions([]))).toEqual(["a"]);
  });

  it("count a new one that the server had and then lost, though no answer said it was saved", () => {
    const seen = draftOf(mine.elements, serverRevisions([...server, element("c", 2)]), mine);
    expect(changedElsewhere(seen, serverRevisions(server))).toEqual(["c"]);
    // Shown over a scene without it, it is still one the server had.
    const again = draftOf(mine.elements, serverRevisions(server), seen);
    expect(changedElsewhere(again, serverRevisions(server))).toEqual(["c"]);
    // One that never got there was deleted by nobody.
    expect(changedElsewhere(mine, serverRevisions(server))).toEqual([]);
  });

  it("keep where a change started once they are shown over newer work", () => {
    const newer = [server[0]!, element("b", 5)];
    const again = draftOf(mine.elements, serverRevisions(newer), mine);
    const now = serverRevisions(newer);
    expect(changedElsewhere(again, now)).toEqual([now.get("b")]);
  });
});
