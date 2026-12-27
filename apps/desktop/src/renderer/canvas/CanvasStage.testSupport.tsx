import { render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { vi } from "vitest";
import { CanvasStage } from "./CanvasStage";
import type { Placement } from "./types";

export type StageProps = ComponentProps<typeof CanvasStage>;

export function card(id: string, x: number, y = 0, width = 200, height = 100): Placement {
  return { id, source: { kind: "app", path: id }, z: 1, bounds: { x, y, width, height } };
}

export function mockStageBounds() {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 1000, 800),
  );
}

export function renderStage(placements: Placement[], more: Partial<StageProps>) {
  let props: StageProps = {
    placements,
    camera: { x: 0, y: 0, zoom: 1 },
    activeId: null,
    expandedId: null,
    onCamera: vi.fn(),
    onFocus: vi.fn(),
    onMove: vi.fn(),
    onExpand: vi.fn(),
    renderTitle: (p) => p.id,
    renderBody: () => null,
    ...more,
  };
  const { rerender } = render(<CanvasStage {...props} />);
  return {
    props,
    stage: screen.getByRole("region", { name: "Canvas" }),
    grip: (id: string) => screen.getByRole("group", { name: id }),
    show(next: Partial<StageProps>) {
      props = { ...props, ...next };
      rerender(<CanvasStage {...props} />);
    },
  };
}
