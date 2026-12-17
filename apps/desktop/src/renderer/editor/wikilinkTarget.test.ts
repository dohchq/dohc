import { describe, expect, it } from "vitest";
import { wikilinkTargets } from "./wikilinkTarget";

const wikilinkTarget = (source: string, target: string, paths: string[]) =>
  wikilinkTargets(paths)(source, target);

const canvas = "canvas-40474969-0000-4000-8000-000000000000";
const other = "canvas-8b1f0c2e-0000-4000-8000-000000000000";

describe("wikilinkTargets", () => {
  it("writes the bare name for a note beside the source", () => {
    const paths = [`${canvas}/Notes.md`, `${canvas}/Packing.md`, `${other}/Packing.md`];
    expect(wikilinkTarget(`${canvas}/Notes.md`, `${canvas}/Packing.md`, paths)).toBe("Packing");
  });

  it("writes the bare name for a note elsewhere when no other file shares it", () => {
    const paths = [`${canvas}/Notes.md`, `${other}/Packing.md`];
    expect(wikilinkTarget(`${canvas}/Notes.md`, `${other}/Packing.md`, paths)).toBe("Packing");
  });

  it("keeps the path when another file elsewhere shares the name", () => {
    const paths = [`${canvas}/Notes.md`, `${other}/Packing.md`, "trips/Packing.md"];
    expect(wikilinkTarget(`${canvas}/Notes.md`, `${other}/Packing.md`, paths)).toBe(
      `${other}/Packing`,
    );
  });

  it("keeps the path when a file of another kind shares the name", () => {
    const paths = [`${canvas}/Notes.md`, `${other}/Itinerary.md`, "Itinerary.pdf"];
    expect(wikilinkTarget(`${canvas}/Notes.md`, `${other}/Itinerary.md`, paths)).toBe(
      `${other}/Itinerary`,
    );
  });

  it("keeps the path when a file beside the source would take the bare name", () => {
    const paths = [`${canvas}/Notes.md`, `${canvas}/Packing.pdf`, `${other}/Packing.md`];
    expect(wikilinkTarget(`${canvas}/Notes.md`, `${other}/Packing.md`, paths)).toBe(
      `${other}/Packing`,
    );
  });

  it("matches names regardless of case, as the engine does", () => {
    const paths = [`${canvas}/Notes.md`, `${other}/Packing.md`, "trips/packing.md"];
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

  it("keeps the path for a name the editor would read as an embed", () => {
    const paths = [`${canvas}/Notes.md`, `${canvas}/!Packing.md`];
    expect(wikilinkTarget(`${canvas}/Notes.md`, `${canvas}/!Packing.md`, paths)).toBe(
      `${canvas}/!Packing`,
    );
  });

  it("links a note at the top of the home from the top when one beside the source shares its name", () => {
    const paths = [`${canvas}/Notes.md`, `${canvas}/Packing.md`, "Packing.md"];
    expect(wikilinkTarget(`${canvas}/Notes.md`, "Packing.md", paths)).toBe("/Packing");
    expect(wikilinkTarget(`${canvas}/Notes.md`, `${canvas}/Packing.md`, paths)).toBe("Packing");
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

  it("links a note at the home's top level by name", () => {
    const paths = ["Notes.md", "Inbox.md"];
    expect(wikilinkTarget("Notes.md", "Inbox.md", paths)).toBe("Inbox");
  });
});
