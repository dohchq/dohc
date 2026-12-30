// @vitest-environment jsdom
import { act, createElement as h, type ComponentProps, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CanvasCard } from "./CanvasCard";
import type { Widget } from "./Widget";

const draw = vi.fn<(props: ComponentProps<typeof Widget>) => null>(() => null);
vi.mock("./Widget", () => ({ Widget: (props: ComponentProps<typeof Widget>) => draw(props) }));
vi.mock("../Landed", () => ({ Settles: ({ children }: { children: ReactNode }) => children }));
vi.mock("../home/captureLanding", () => ({
  LandsOnCapture: ({ children }: { children: ReactNode }) => children,
}));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

type Props = ComponentProps<typeof CanvasCard>;

it("draws a card again only when what it shows changes, and its taps follow the screen", () => {
  const first = { open: vi.fn(), showChange: vi.fn() };
  const now = { open: vi.fn(), showChange: vi.fn() };
  const actions = { current: first };
  const root = createRoot(document.createElement("div"));
  let props: Props = {
    id: "a",
    source: { kind: "list", name: "Tasks", caption: "1 filter" },
    sticky: undefined,
    change: { by: undefined, landed: false, since: "1" },
    flex: 1,
    inset: 0,
    landing: null,
    actions,
  };
  const draws = (next: Partial<Props>) => {
    props = { ...props, ...next };
    draw.mockClear();
    act(() => root.render(h(CanvasCard, props)));
    return draw.mock.calls.length;
  };
  expect(draws({})).toBe(1);
  const drawn = draw.mock.lastCall![0];

  // Asked again, the sources give a labelled list as a new object that says the same.
  actions.current = now;
  expect(draws({ source: { ...props.source }, change: { ...props.change! } })).toBe(0);
  drawn.onPress();
  drawn.onShowChange!();
  expect([now.open.mock.calls, now.showChange.mock.calls]).toEqual([[["a"]], [["a"]]]);
  expect(first.open).not.toHaveBeenCalled();

  const changes: Partial<Props>[] = [
    { source: { kind: "list", name: "Tasks", caption: "2 filters" } },
    { change: { ...props.change!, landed: true } },
    { change: null },
    { sticky: true },
    { flex: 0.8 },
    { inset: 12 },
    { landing: { seq: 1, shown: { current: 0 } } },
    { id: "b" },
  ];
  for (const change of changes) expect(draws(change), JSON.stringify(change)).toBe(1);
  act(() => root.unmount());
});
