// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UNDO_ENDED, useShellError } from "./useShellError";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const strict = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>;

describe("useShellError", () => {
  it("runs a retry exactly once, even under Strict Mode, and drops the row", () => {
    const retry = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"), { wrapper: strict });
    act(() =>
      result.current.reportShellError("Could not refresh history.", new Error("timeout"), retry),
    );
    expect(result.current.shellErrors).toHaveLength(1);
    const id = result.current.shellErrors[0]!.id;

    act(() => result.current.retryShellError(id));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(result.current.shellErrors).toEqual([]);
  });
});

describe("success notices", () => {
  it("refuses an Undo pressed after its deadline before its timer runs", () => {
    const undo = vi.fn();
    const now = vi.spyOn(Date, "now");
    try {
      const { result } = renderHook(() => useShellError("ws-a"));
      act(() =>
        result.current.showSuccessNotice("Removed ana@example.com from Trip.", {
          run: undo,
          until: Date.now() + 1_000,
        }),
      );
      now.mockReturnValue(Date.now() + 2_000);
      act(() => result.current.runShellErrorAction(result.current.shellErrors[0]!.id));
      expect(undo).not.toHaveBeenCalled();
      expect(result.current.shellErrors[0]!.lastLine).toBe(UNDO_ENDED);
    } finally {
      now.mockRestore();
    }
  });
});
