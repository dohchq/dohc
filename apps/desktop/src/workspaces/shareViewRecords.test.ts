import { describe, expect, it } from "vitest";
import {
  engineGrantedSelector,
  recordedShareSelector,
  sharePinAtStatedLevel,
} from "./shareViewRecords";

describe("a membership's pinned grant", () => {
  const whole = { paths: [], versionId: null, access: "comment", wholeWorkspace: true } as const;

  it("is refused with paths, a version, or a flag that is not true", () => {
    for (const damaged of [
      { ...whole, paths: ["docs"] },
      { ...whole, versionId: "v1" },
      { ...whole, wholeWorkspace: "true" },
      { ...whole, wholeWorkspace: false },
    ]) {
      expect(recordedShareSelector(damaged), JSON.stringify(damaged)).toBeNull();
    }
  });

  it("travels to the engine with every dimension", () => {
    expect(engineGrantedSelector(whole)).toEqual(whole);
    expect(engineGrantedSelector({ paths: ["docs"], versionId: null, access: "view" })).toEqual({
      paths: ["docs"],
      versionId: null,
      access: "view",
    });
  });
});

const pin = { paths: ["docs", "tasks"], versionId: null, access: "view" };

describe("sharePinAtStatedLevel", () => {
  it.each([
    ["view", "edit"],
    ["edit", "view"],
  ])("moves a pin at %s to the stated %s and keeps its paths and version", (pinned, stated) => {
    for (const versionId of [null, "saved-version"]) {
      expect(
        sharePinAtStatedLevel(
          { ...pin, versionId, access: pinned },
          { paths: ["docs", "tasks"], versionId, access: stated },
        ),
      ).toEqual({ paths: ["docs", "tasks"], versionId, access: stated });
    }
  });
});

describe("a canvas share's included lists", () => {
  const canvas = { paths: ["canvas-1"], versionId: null, access: "edit" as const };
  const pinned = { ...canvas, collectionFolders: ["Tasks", "Work/Leads"] };

  it("are pinned beside the canvas, and a damaged list of them is refused", () => {
    expect(recordedShareSelector(pinned)).toEqual(pinned);
    for (const collectionFolders of [[], ["../Tasks"], "Tasks", [""], Array(65).fill("Tasks")])
      expect(recordedShareSelector({ ...canvas, collectionFolders })).toBeNull();
  });

  it("follow the stated level, and never change after the copy was opened", () => {
    expect(sharePinAtStatedLevel(pinned, { ...pinned, access: "view" })).toEqual({
      ...pinned,
      access: "view",
    });
    expect(
      sharePinAtStatedLevel(pinned, { ...pinned, collectionFolders: ["Tasks"], access: "view" }),
    ).toBeNull();
    // A copy opened by a dohc that didn't know lists of files keeps its level and gains none.
    expect(sharePinAtStatedLevel(canvas, { ...pinned, access: "view" })).toEqual({
      ...canvas,
      access: "view",
    });
  });
});
