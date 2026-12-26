import { expect, it } from "vitest";
import { interfaceWords } from "./index";

it("tells people their work is saved when they are offline", () => {
  expect(interfaceWords.offline).toContain("saved");
});
