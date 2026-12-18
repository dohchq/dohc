import { afterEach, expect, it, vi } from "vitest";
import { wikilinkTargets } from "../editor/wikilinkTarget";
import { canvasPages } from "./canvasPages";

vi.mock("../editor/wikilinkTarget", async (original) => {
  const actual = await original<typeof import("../editor/wikilinkTarget")>();
  return { wikilinkTargets: vi.fn(actual.wikilinkTargets) };
});

const fair = "canvas-40474969-0000-4000-8000-000000000000";
const titles = new Map([[fair, "Print fair"]]);
const entries = () => [
  { path: `${fair}/canvas.dohc.json`, kind: "file" as const },
  { path: `${fair}/Notes.md`, kind: "file" as const },
  { path: `${fair}/Packing.md`, kind: "file" as const },
  { path: "Packing.md", kind: "file" as const },
];

afterEach(() => vi.mocked(wikilinkTargets).mockClear());

it("builds the link index once for every note card that reads the same file list", () => {
  const files = entries();
  const notes = canvasPages(files, [fair], `${fair}/Notes.md`, titles);
  const packing = canvasPages(files, [fair], `${fair}/Packing.md`, titles);
  expect(wikilinkTargets).toHaveBeenCalledTimes(1);
  // Each card still gets links that read from its own note.
  expect(notes.find((page) => page.path === `${fair}/Packing.md`)?.link).toBe("Packing");
  expect(packing.find((page) => page.path === "Packing.md")?.link).toBe("/Packing");
  expect(notes.map((page) => page.where)).toEqual(["Print fair", "Print fair", undefined]);
  // A fresh folder array with the same names reuses the index. Each call gets
  // its own pages, so no card's list outlives the card that asked for it.
  const again = canvasPages(files, [fair], `${fair}/Notes.md`, titles);
  expect(again).not.toBe(notes);
  expect(again).toEqual(notes);
  expect(wikilinkTargets).toHaveBeenCalledTimes(1);
});

it("rebuilds for a new file list, other folders or other canvas titles", () => {
  const files = entries();
  const first = canvasPages(files, [fair], `${fair}/Notes.md`, titles);
  const next = canvasPages(entries(), [fair], `${fair}/Notes.md`, titles);
  expect(next).not.toBe(first);
  expect(next).toEqual(first);
  expect(wikilinkTargets).toHaveBeenCalledTimes(2);
  const renamed = canvasPages(files, [fair], `${fair}/Notes.md`, new Map([[fair, "Shop"]]));
  expect(renamed[0]?.where).toBe("Shop");
  expect(wikilinkTargets).toHaveBeenCalledTimes(3);
  // A folder named like a note makes its bare name ambiguous.
  const withFolder = canvasPages(files, [fair, `${fair}/Packing`], `${fair}/Notes.md`, titles);
  expect(withFolder.find((page) => page.path === `${fair}/Packing.md`)?.link).toBe(
    `${fair}/Packing`,
  );
  expect(wikilinkTargets).toHaveBeenCalledTimes(4);
});
