// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("./workbench/quick-open-rank", async (importOriginal) => {
  const original = await importOriginal<typeof import("./workbench/quick-open-rank")>();
  return {
    ...original,
    prepareQuickOpenPaths: vi.fn(original.prepareQuickOpenPaths),
  };
});

import { QuickOpenPalette } from "./QuickOpenPalette";
import { prepareQuickOpenPaths } from "./workbench/quick-open-rank";

const files = [{ path: "notes.md" }, { path: "docs/report.md" }];
const recent = ["docs/report.md"];
const pinned = ["notes.md"];
const onOpenPath = vi.fn();
const onClose = vi.fn();

function palette(
  overrides: {
    files?: readonly { path: string }[];
    recent?: readonly string[];
    pinned?: readonly string[];
    preparing?: boolean;
    onOpenPath?: (path: string) => void;
    onClose?: () => void;
  } = {},
) {
  return (
    <QuickOpenPalette
      files={overrides.files ?? files}
      recent={overrides.recent ?? recent}
      pinned={overrides.pinned ?? pinned}
      preparing={overrides.preparing}
      onOpenPath={overrides.onOpenPath ?? onOpenPath}
      onClose={overrides.onClose ?? onClose}
    />
  );
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(prepareQuickOpenPaths).mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("says it is loading files until they arrive, then shows what the typed words match", () => {
  const view = render(palette({ files: [], preparing: true }));
  fireEvent.change(screen.getByRole("combobox", { name: "File" }), {
    target: { value: "report docs" },
  });
  expect(screen.getByRole("status").textContent).toBe("Loading files…");
  expect(screen.getByRole("listbox").textContent).toBe("");

  view.rerender(palette({ preparing: false }));
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getAllByRole("option").map((option) => option.getAttribute("aria-label"))).toEqual([
    "docs/report.md",
  ]);
});
