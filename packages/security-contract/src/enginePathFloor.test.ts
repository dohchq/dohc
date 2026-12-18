import { expect, it } from "vitest";
import { classifyEngineFilePath, classifyEngineFilePathForRead } from "./enginePathFloor";
import fixtures from "../../../crates/dohc-engine-files/src/pathFoldFixtures.json";

it.each(fixtures)("classifies shared fixture $input", ({ input, ignored }) => {
  expect(classifyEngineFilePath(`notes/${input}/x.md`).kind).toBe(ignored ? "ignored" : "tracked");
  expect(classifyEngineFilePath(`${input}/x.md`).kind).toBe(ignored ? "ignored" : "tracked");
});

it("ignores reserved names in any case or hidden spelling, and tracks ordinary look-alikes", () => {
  for (const name of [".DOHC", ".do‍hc", ".GIT", "NODE_MODULES", ".DOHC-WRITE-tmp"]) {
    const path = `notes/${name}/engine/private.md`;
    expect(classifyEngineFilePath(path), name).toEqual({ kind: "ignored" });
    for (const platform of ["linux", "darwin", "win32"] as const) {
      expect(classifyEngineFilePathForRead(path, platform), name).toEqual({ kind: "ignored" });
    }
  }
  for (const name of [".dohc-notes", "my-node_modules"])
    expect(classifyEngineFilePath(`${name}/notes.md`), name).toEqual({ kind: "tracked" });
});
