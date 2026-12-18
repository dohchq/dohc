// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { splitPath } from "./PathLine";

describe("splitPath", () => {
  it("splits a POSIX path on / only, so a backslash stays in its name", () => {
    expect(splitPath("/home/sam/a\\b")).toEqual({ first: "/home/", middle: "sam/", name: "a\\b" });
  });
});
