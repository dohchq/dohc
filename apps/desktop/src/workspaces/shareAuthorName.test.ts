import { describe, expect, it } from "vitest";
import { othersAuthorName } from "./shareAuthorName";

const view = { granterUserId: "owner", sharerName: "Ana", granterEmail: "ana@dohc.test" };

describe("othersAuthorName", () => {
  it("names an owner with no profile name by the share, never as You", () => {
    expect(othersAuthorName({ authorDisplayName: "You", authorUserId: "owner" }, view)).toBe("Ana");
    expect(
      othersAuthorName(
        { authorDisplayName: "You", authorUserId: "owner" },
        { ...view, sharerName: null },
      ),
    ).toBe("ana@dohc.test");
  });

  it("keeps a named owner's own name", () => {
    expect(othersAuthorName({ authorDisplayName: "Sam", authorUserId: "owner" }, view)).toBe("Sam");
  });

  it("names anyone else with no profile name as Someone", () => {
    expect(othersAuthorName({ authorDisplayName: "You", authorUserId: "friend" }, view)).toBe(
      "Someone",
    );
    expect(
      othersAuthorName({ authorDisplayName: "You" }, { ...view, granterUserId: undefined }),
    ).toBe("Someone");
  });
});
