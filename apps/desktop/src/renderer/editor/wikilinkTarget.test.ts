import { describe, expect, it } from "vitest";
import { wikilinkTargets } from "./wikilinkTarget";

const wikilinkTarget = (source: string, target: string, paths: string[]) =>
  wikilinkTargets(paths)(source, target);

const canvas = "canvas-40474969-0000-4000-8000-000000000000";
const other = "canvas-8b1f0c2e-0000-4000-8000-000000000000";

describe("wikilinkTargets", () => {
  it("keeps the path when another file elsewhere shares the name", () => {
    const paths = [`${canvas}/Notes.md`, `${other}/Packing.md`, "trips/Packing.md"];
    expect(wikilinkTarget(`${canvas}/Notes.md`, `${other}/Packing.md`, paths)).toBe(
      `${other}/Packing`,
    );
  });

  it("keeps the path for names the engine reads specially", () => {
    const paths = [`${canvas}/Notes.md`, `${canvas}/50% off#1.md`];
    expect(wikilinkTarget(`${canvas}/Notes.md`, `${canvas}/50% off#1.md`, paths)).toBe(
      `${canvas}/50% off#1`,
    );
  });

  it("keeps the path for a name the engine would read as a scheme or trim", () => {
    const paths = [`${canvas}/Notes.md`, `${canvas}/Re: Packing.md`, `${canvas}/ Packing.md`];
    expect(wikilinkTarget(`${canvas}/Notes.md`, `${canvas}/Re: Packing.md`, paths)).toBe(
      `${canvas}/Re: Packing`,
    );
    expect(wikilinkTarget(`${canvas}/Notes.md`, `${canvas}/ Packing.md`, paths)).toBe(
      `${canvas}/ Packing`,
    );
    expect(wikilinkTarget("Notes.md", "Re: Packing.md", ["Notes.md", "Re: Packing.md"])).toBe(
      "/Re: Packing",
    );
  });
});
