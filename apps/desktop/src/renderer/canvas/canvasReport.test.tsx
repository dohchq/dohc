// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { ShellErrorReporter, type ReportShellFailure } from "../shell/useShellError";
import {
  addNoticeIdentity,
  useCanvasReport,
  useSourcesOpening,
  widgetHeading,
} from "./canvasReport";

function reported(cause: unknown, sentence = "dohc could not prepare this field change.") {
  const failure = vi.fn<ReportShellFailure>();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ShellErrorReporter.Provider value={failure}>{children}</ShellErrorReporter.Provider>
  );
  const { result } = renderHook(() => useCanvasReport(), { wrapper });
  result.current(sentence, cause);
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

  it("say why once, when the caller's sentence already says it", () => {
    const why = "dohc is busy. Try again in a moment.";
    const failure = reported(new Error(why), `dohc could not load this chat. ${why}`);
    expect(failure.message).toBe(`dohc could not load this chat. ${why}`);
  });

  it("keep the sentence alone when the error says nothing a person reads", () => {
    const failure = reported(new Error('{"stage":"prepare"}'));
    expect(failure.message).toBe("dohc could not prepare this field change.");
    expect(failure.cause).toBeInstanceOf(Error);
  });

  it("keep the identity that lets a fixed problem take its row back", () => {
    const failure = vi.fn<ReportShellFailure>();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ShellErrorReporter.Provider value={failure}>{children}</ShellErrorReporter.Provider>
    );
    const { result } = renderHook(() => useCanvasReport(), { wrapper });
    result.current("Couldn’t read Shop.", undefined, null, "canvas-unreadable:shop");
    expect(failure.mock.calls[0]![0].identity).toBe("canvas-unreadable:shop");
  });

  it("keep the details that say why, such as a failed agent check's cause", () => {
    const failure = vi.fn<ReportShellFailure>();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ShellErrorReporter.Provider value={failure}>{children}</ShellErrorReporter.Provider>
    );
    const { result } = renderHook(() => useCanvasReport(), { wrapper });
    const cause = ["Cause", "The agent exited before replying to the test."] as const;
    result.current("The agent Nova did not reply to the check.", undefined, null, "check", [cause]);
    expect(failure.mock.calls[0]![0].details).toEqual([cause]);
  });

  it("keep a failed table's notice when another table in its dataset is added", () => {
    const table = (tableId: string) =>
      addNoticeIdentity("shop", {
        kind: "table",
        path: "stock-orders/dataset.json",
        datasetId: "stock-orders",
        tableId,
      });
    expect(table("items")).not.toBe(table("orders"));
    expect(table("items")).toBe(table("items"));
  });
});

describe("a widget's heading", () => {
  const list = {
    kind: "table",
    path: "Tasks/dataset.json",
    datasetId: "tasks",
    tableId: "items",
  } as const;

  it("names a list once it reads its title, and never as its dataset.json before", () => {
    expect(widgetHeading(list, undefined)).toBe("");
    expect(widgetHeading({ ...list, name: "Tasks" }, undefined)).toBe("Tasks");
    expect(widgetHeading(list, "Tasks")).toBe("Tasks");
  });

  it("names an app once it reads its title, and never as its folder before", () => {
    const app = { kind: "app", path: "Apps/club-shop" } as const;
    expect(widgetHeading(app, undefined)).toBe("");
    expect(widgetHeading(app, "Club orders")).toBe("Club orders");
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

  it("stays unavailable while later rechecks run", () => {
    const step = opening("a", answer(new Map()));
    expect(step("a", answer(new Map()))).toBe(false);
    expect(step("a", { value: new Map(), pending: true, error: null })).toBe(false);
  });

  it("is unavailable at once when the lookup fails", () => {
    const step = opening("a", { value: undefined, pending: true, error: null });
    expect(step("a", { value: undefined, pending: false, error: new Error("no") })).toBe(false);
  });

  it("opens again when the widgets change", () => {
    const step = opening("a", answer(new Map()));
    expect(step("a", answer(new Map()))).toBe(false);
    expect(step("a,b", { value: undefined, pending: true, error: null })).toBe(true);
    expect(step("a,b", answer(new Map()))).toBe(true);
  });
});
