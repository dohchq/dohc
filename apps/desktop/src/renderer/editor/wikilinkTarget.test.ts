import { describe, expect, it } from "vitest";
import { linkResolver } from "@dohc/workspace-contracts/link-resolution";
import { wikilinkTargets } from "./wikilinkTarget";

const wikilinkTarget = (source: string, target: string, paths: string[]) =>
  wikilinkTargets(paths)(source, target);

const canvas = "canvas-40474969-0000-4000-8000-000000000000";
const other = "canvas-8b1f0c2e-0000-4000-8000-000000000000";

describe("wikilinkTargets", () => {
  it("keeps the path when another file elsewhere shares the name", () => {
    const paths = [`${canvas}/Notes.md`, `${other}/Packing.md`, "trips/Packing.md"];
    expect(wikilinkTarget(`${canvas}/Notes.md`, `${other}/Packing.md`, paths)).toBe(
      `${other}/Packing.md`,
    );
  });

  it("opens the chosen page when its name contains link delimiters or escapes", () => {
    const source = `${canvas}/Notes.md`;
    const targets = ["Packing #2", "Packing?2", "Packing %232", "Packing [2]", "Packing|2"].map(
      (name) => `${other}/${name}.md`,
    );
    const paths = [source, `${canvas}/Packing #2.md`, `${other}/Packing.md`, ...targets];
    const link = wikilinkTargets(paths);
    const resolver = linkResolver(paths);
    for (const path of targets) expect(link(source, path)).not.toMatch(/[|[\]]/u);
    expect(targets.map((path) => resolver.resolve(source, link(source, path), "wikilink"))).toEqual(
      targets,
    );
  });

  it("keeps the extension when a sibling already owns the shorter name", () => {
    const files = ["Trip.md", "Trip", "routes/Trip #2.md", "routes/Trip #2", "Note.md"];
    const link = wikilinkTargets(files);
    const resolver = linkResolver(files);
    for (const target of ["Trip.md", "routes/Trip #2.md"]) {
      expect(resolver.resolve("Note.md", link("Note.md", target), "wikilink")).toBe(target);
    }
  });

  it("keeps the path for a name the engine would read as a scheme or trim", () => {
    // The live editor reads a bare Plan.md as Plan.
    expect(
      wikilinkTarget("Note.md", "a/Plan.md.md", ["Note.md", "a/Plan.md.md", "b/Plan.md"]),
    ).toContain("/");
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
