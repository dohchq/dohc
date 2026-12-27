import { vi } from "vitest";
import type { CanvasContext } from "./types";

export function canvasContext(
  overrides: Partial<CanvasContext> & { folder: string },
): CanvasContext {
  return {
    workspaceId: "home",
    channel: {} as CanvasContext["channel"],
    title: overrides.folder,
    files: [],
    folders: [],
    settings: null,
    revision: 0,
    open: vi.fn(),
    report: vi.fn(),
    refuseAdd: vi.fn(),
    notice: vi.fn(),
    refresh: vi.fn(),
    openSettings: vi.fn(),
    ...overrides,
  };
}
