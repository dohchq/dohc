import { describe, expect, it } from "vitest";
import { liveDocumentKindForPath } from "./liveDocuments";

describe("liveDocumentKindForPath", () => {
  it("classifies Markdown paths as rich documents", () => {
    for (const path of [
      "notes/today.md",
      "README.MD",
      "notes/plan.markdown",
      "notes/PLAN.MarkDown",
    ]) {
      expect(liveDocumentKindForPath(path)).toBe("richdoc");
    }
  });

  it.each(["drawings/plan.excalidraw", "drawings/PLAN.EXCALIDRAW"])(
    "classifies %s as a scene",
    (path) => {
      expect(liveDocumentKindForPath(path)).toBe("scene");
    },
  );

  it("leaves other paths outside live document sessions", () => {
    for (const path of [
      "notes/today",
      "notes/today.mdx",
      "notes/today.md.bak",
      "notes/markdown",
      "drawings/plan.excalidraw.json",
      "notes/a.constructor",
      "notes/a.__proto__",
    ]) {
      expect(liveDocumentKindForPath(path)).toBeNull();
    }
  });

  it("ignores extension names inherited from a poisoned object prototype", () => {
    Object.defineProperty(Object.prototype, "poisonedextension", {
      configurable: true,
      value: "scene",
    });

    try {
      expect(liveDocumentKindForPath("notes/a.poisonedextension")).toBeNull();
    } finally {
      delete (Object.prototype as Record<string, unknown>).poisonedextension;
    }
  });
});
