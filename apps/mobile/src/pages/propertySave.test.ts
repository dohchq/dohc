import { collectionWords } from "@dohc/interface-words/collections";
import { describe, expect, it } from "vitest";
import { propertySave } from "./propertySave";

describe("saving a property edit left open", () => {
  it.each([
    ["live", { live: true, fallback: false }],
    ["through the server", { live: false, fallback: true }],
  ])("refuses a different file now at the path, %s", (_way, ways) => {
    expect(propertySave("file-a", { objectId: "file-b", ...ways })).toEqual({
      to: "nowhere",
      reason: collectionWords.propertyFileReplaced,
    });
  });

  it("saves to the file it was opened on, even when that file starts or stops being live meanwhile", () => {
    const page = { objectId: "file-a" };
    expect(propertySave("file-a", { ...page, live: true, fallback: false })).toEqual({
      to: "live",
    });
    expect(propertySave("file-a", { ...page, live: false, fallback: true })).toEqual({
      to: "file",
      expectedObjectId: "file-a",
    });
  });

  it("saves nowhere while the page takes no edits", () => {
    for (const objectId of ["file-a", null])
      expect(propertySave("file-a", { objectId, live: false, fallback: false })).toEqual({
        to: "nowhere",
        reason: collectionWords.editPropertyFailed,
      });
  });
});
