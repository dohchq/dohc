import { describe, expect, it } from "vitest";
import {
  engineGrantedSelector,
  recordedShareSelector,
  sharePinAtStatedLevel,
} from "./shareViewRecords";

describe("a membership's pinned grant", () => {
  const whole = { paths: [], versionId: null, access: "comment", wholeWorkspace: true } as const;

  it("reads back as the whole workspace", () => {
    expect(recordedShareSelector(whole)).toEqual(whole);
  });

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

  it("keeps a version pin when the statement names main or another version", () => {
    const versionPin = { paths: [], versionId: "saved-version", access: "view" };
    expect(
      sharePinAtStatedLevel(versionPin, { paths: [], versionId: "other-version", access: "edit" }),
    ).toBeNull();
    expect(
      sharePinAtStatedLevel(versionPin, { paths: ["docs"], versionId: null, access: "edit" }),
    ).toBeNull();
  });
});
