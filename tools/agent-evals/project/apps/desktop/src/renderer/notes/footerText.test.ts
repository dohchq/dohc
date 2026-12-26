import { expect, it } from "vitest";
import { footerText } from "./footerText";

it("shows the word count", () => {
  expect(footerText("one two three")).toBe("3 words");
});
