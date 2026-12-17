// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { ShellErrorReporter, type ReportShellFailure } from "../shell/useShellError";
import { useCanvasReport } from "./canvasReport";

function reported(cause: unknown) {
  const failure = vi.fn<ReportShellFailure>();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ShellErrorReporter.Provider value={failure}>{children}</ShellErrorReporter.Provider>
  );
  const { result } = renderHook(() => useCanvasReport(), { wrapper });
  result.current("dohc could not prepare this field change.", cause);
  return failure.mock.calls[0]![0];
}

describe("canvas failure reports", () => {
  it("say why, when main refused with a sentence", () => {
    const why =
      "Collection storage is full: this change needs 1.0 MB, and 1.2 MB of the 1.5 MB limit is in use.";
    const failure = reported(
      new Error(`Error invoking remote method 'desktop:dataset': Error: ${why}`),
    );
    expect(failure.message).toBe(`dohc could not prepare this field change. ${why}`);
  });

  it("keep the sentence alone when the error says nothing a person reads", () => {
    const failure = reported(new Error('{"stage":"prepare"}'));
    expect(failure.message).toBe("dohc could not prepare this field change.");
    expect(failure.cause).toBeInstanceOf(Error);
  });
});
