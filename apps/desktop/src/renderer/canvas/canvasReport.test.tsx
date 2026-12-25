// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { ShellErrorReporter, type ReportShellFailure } from "../shell/useShellError";
import { useCanvasReport, useSourcesOpening } from "./canvasReport";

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
});

describe("a widget without a source", () => {
  type Lookup = { value: unknown; pending: boolean; error: unknown };
  const answer = (value: unknown): Lookup => ({ value, pending: false, error: null });
  const opening = (key: string, lookup: Lookup) => {
    const view = renderHook((props) => useSourcesOpening(props.key, props.lookup), {
      initialProps: { key, lookup },
    });
    return (next: string, lookup: Lookup) => {
      view.rerender({ key: next, lookup });
      return view.result.current;
    };
  };

  it("stays opening until a recheck also misses it, not on the first answer", () => {
    const step = opening("a", { value: undefined, pending: true, error: null });
    const first = new Map();
    expect(step("a", answer(first))).toBe(true);
    expect(step("a", { value: first, pending: true, error: null })).toBe(true);
    expect(step("a", answer(new Map()))).toBe(false);
  });

  it("is opening before the lookup has started", () => {
    const step = opening("a", { value: undefined, pending: false, error: null });
    expect(step("a", { value: undefined, pending: false, error: null })).toBe(true);
    expect(step("a,b", { value: undefined, pending: false, error: null })).toBe(true);
  });
});
