// @vitest-environment jsdom
import type { SaveState } from "@dohc/workspace-contracts/save-state";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkbenchTab } from "../workbench/workbenchState";
import { useEditorRegistry } from "./useEditorRegistry";

afterEach(cleanup);

const problem = { reason: "disk full", issueId: null };

function mountEditor() {
  const tab: WorkbenchTab = { path: "a.md" };
  let renders = 0;
  const hook = renderHook(() => {
    renders += 1;
    return useEditorRegistry("workspace-1", [tab]);
  });
  const editor = hook.result.current.callbacksForEditor("group-1", tab);
  const flush = vi.fn(async () => {});
  act(() => editor.registerDraftFlush(flush));
  return {
    registry: () => hook.result.current,
    callbacks: editor,
    report: (state: SaveState) => act(() => editor.onSaveStateChange(state)),
    unmount: () => act(() => editor.registerDraftFlush(null)),
    renders: () => renders,
    flush,
  };
}

describe("editor registry", () => {
  it("keeps a failed save marked while the person types again", () => {
    const editor = mountEditor();
    editor.report({ kind: "saving" });
    editor.report({ kind: "error", ...problem });
    expect(editor.registry().dirtyPaths).toEqual(new Set(["a.md"]));
    const marked = editor.renders();
    editor.report({ kind: "saving" });
    editor.report({ kind: "error", ...problem });
    expect(editor.registry().dirtyPaths).toEqual(new Set(["a.md"]));
    expect(editor.renders()).toBe(marked);
    editor.report({ kind: "saved-here" });
    expect(editor.registry().dirtyPaths.size).toBe(0);
  });

  it("marks a file changed outside dohc until recovery takes the text", () => {
    const editor = mountEditor();
    editor.report({ kind: "saving" });
    editor.report({ kind: "changed-on-disk", ...problem });
    expect(editor.registry().dirtyPaths).toEqual(new Set(["a.md"]));
    editor.report({ kind: "unknown" });
    expect(editor.registry().dirtyPaths.size).toBe(0);
    expect(editor.registry().unsettledPaths().size).toBe(0);
  });

  // A close asks first only for these: History holds a file changed outside dohc.
  it("counts a tab as failed only while its last save failed", () => {
    const editor = mountEditor();
    editor.report({ kind: "error", ...problem });
    expect(editor.registry().failedPaths()).toEqual(new Set(["a.md"]));
    editor.report({ kind: "saving" });
    expect(editor.registry().failedPaths()).toEqual(new Set(["a.md"]));
    editor.report({ kind: "changed-on-disk", ...problem });
    expect(editor.registry().failedPaths().size).toBe(0);
    editor.report({ kind: "error", ...problem });
    editor.unmount();
    expect(editor.registry().failedPaths().size).toBe(0);
  });

  it("flushes again when a new burst starts during the flush", async () => {
    const editor = mountEditor();
    editor.report({ kind: "saving" });
    editor.flush.mockImplementationOnce(async () => {
      editor.callbacks.onSaveStateChange({ kind: "saved-here" });
      editor.callbacks.onSaveStateChange({ kind: "saving" });
    });
    await act(() => editor.registry().flushStableDrafts());
    expect(editor.flush).toHaveBeenCalledTimes(2);
  });
});
