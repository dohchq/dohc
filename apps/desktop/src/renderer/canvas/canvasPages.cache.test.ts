import { afterEach, expect, it, vi } from "vitest";
import { wikilinkLookup } from "../editor/wikilinkPlugin";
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

it("shares one list and one lookup between note cards in the same folder", () => {
  const files = entries();
  const notes = canvasPages(files, [fair], `${fair}/Notes.md`, titles);
  // A fresh folder array with the same names still shares.
  const packing = canvasPages(files, [fair], `${fair}/Packing.md`, titles);
  expect(packing).toBe(notes);
  expect(wikilinkLookup(packing)).toBe(wikilinkLookup(notes));
  expect(notes.find((page) => page.path === `${fair}/Packing.md`)?.link).toBe("Packing");
  expect(notes.find((page) => page.path === "Packing.md")?.link).toBe("/Packing");
  expect(notes.map((page) => page.where)).toEqual(["Print fair", "Print fair", undefined]);
  expect(wikilinkTargets).toHaveBeenCalledTimes(1);
});

it("gives cards in different folders links that read from their own folder", () => {
  const files = entries();
  const inside = canvasPages(files, [fair], `${fair}/Notes.md`, titles);
  const top = canvasPages(files, [fair], "Packing.md", titles);
  const link = (pages: typeof top, path: string) => pages.find((page) => page.path === path)?.link;
  expect(link(inside, `${fair}/Packing.md`)).toBe("Packing");
  expect(link(top, `${fair}/Packing.md`)).toBe(`${fair}/Packing`);
  expect(link(top, "Packing.md")).toBe("Packing");
  // The same words open the note beside each card.
  expect(wikilinkLookup(inside).get("Packing")?.path).toBe(`${fair}/Packing.md`);
  expect(wikilinkLookup(top).get("Packing")?.path).toBe("Packing.md");
  expect(wikilinkTargets).toHaveBeenCalledTimes(1);
});

it("follows a note that is added, renamed, moved or deleted", () => {
  const read = (paths: string[]) =>
    canvasPages(
      paths.map((path) => ({ path, kind: "file" as const })),
      [fair],
      `${fair}/Notes.md`,
      titles,
    ).map((page) => page.link);
  const notes = `${fair}/Notes.md`;
  expect(read([notes])).toEqual(["Notes"]);
  expect(read([notes, `${fair}/Packing.md`])).toEqual(["Notes", "Packing"]);
  expect(read([notes, `${fair}/Boxes.md`])).toEqual(["Notes", "Boxes"]);
  expect(read([notes, `${fair}/Notes/Boxes.md`, "Boxes.md"])).toEqual([
    "Notes",
    `${fair}/Notes/Boxes`,
    "/Boxes",
  ]);
  expect(read([notes])).toEqual(["Notes"]);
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
