// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { MenuEntry, MenuItem } from "../ui/Menu";
import { WidgetFrame, WidgetViews } from "./WidgetSettings";

// The frame hands Menu a fresh item list each time it renders, so Menu's renders count the frame's.
const menu = vi.hoisted(() => ({ items: [] as MenuEntry[], renders: 0 }));
vi.mock("../ui/Menu", () => ({
  Menu: ({ items }: { items: MenuEntry[] }) => {
    menu.renders++;
    menu.items = items;
    return null;
  },
}));
afterEach(cleanup);

const row = (id: string) =>
  menu.items.find(
    (item): item is MenuItem => typeof item === "object" && "id" in item && item.id === id,
  );

it("re-renders the widget frame only when the view menu changes", () => {
  let tick = () => {};
  let change = (_: { current?: "table" | "board"; disabled?: boolean; shown?: boolean }) => {};
  const picked: string[] = [];
  function Table() {
    const [, setCount] = useState(0);
    const [state, setState] = useState({ current: "table" as const, disabled: false, shown: true });
    tick = () => setCount((n) => n + 1);
    change = (next) => setState((old) => ({ ...old, ...next }) as typeof old);
    // Fresh arrays and callbacks on every render, as a real table gives.
    return state.shown ? (
      <WidgetViews
        kinds={["table", "board"]}
        current={state.current}
        disabled={state.disabled}
        select={(kind) => picked.push(kind + ":" + state.current)}
      />
    ) : null;
  }
  render(
    <WidgetFrame title="Stock" actions={[]}>
      <Table />
    </WidgetFrame>,
  );
  const settled = menu.renders;
  expect(row("table")?.checked).toBe(true);
  act(() => tick());
  act(() => tick());
  expect(menu.renders).toBe(settled);
  act(() => change({ current: "board" }));
  expect(row("board")?.checked).toBe(true);
  act(() => change({ disabled: true }));
  expect(row("table")?.disabled).toBe(true);
  act(() => row("table")!.onSelect());
  expect(picked).toEqual(["table:board"]);
  act(() => change({ shown: false }));
  expect(row("table")).toBeUndefined();
});
