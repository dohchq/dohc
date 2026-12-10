// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { splitPath } from "./PathLine";

describe("splitPath", () => {
  it("keeps the first folder and the name, with every folder between them in the middle", () => {
    expect(splitPath("C:\\Users\\sam\\home\\dohc\\Personal")).toEqual({
      first: "C:\\",
      middle: "Users\\sam\\home\\dohc\\",
      name: "Personal",
    });
    expect(splitPath("/home/sam/dohc/Personal")).toEqual({
      first: "/home/",
      middle: "sam/dohc/",
      name: "Personal",
    });
    expect(splitPath("/home/Personal")).toEqual({ first: "/home/", middle: "", name: "Personal" });
    expect(splitPath("\\\\server\\share\\Trips\\Lisbon")).toEqual({
      first: "\\\\server\\",
      middle: "share\\Trips\\",
      name: "Lisbon",
    });
  });

  it("splits a POSIX path on / only, so a backslash stays in its name", () => {
    expect(splitPath("/home/sam/a\\b")).toEqual({ first: "/home/", middle: "sam/", name: "a\\b" });
  });
});
