import { describe, expect, it } from "vitest";
import { parseInlineAtoms } from "./inlineAtom";

describe("inline value atoms", () => {
  it("survives markdown serializer escaping inside a value", () => {
    expect(parseInlineAtoms("{client: Acme\\_Corp}")[0]).toMatchObject({
      key: "client",
      value: "Acme_Corp",
      valueType: "string",
    });
    expect(parseInlineAtoms("{note: 5 \\* 7}")[0]).toMatchObject({ value: "5 * 7" });
  });
});

describe("inline atom literal handling", () => {
  it("never throws on adversarial input", () => {
    for (const source of ["{", "}", "{{{", "}}}", "{a:{", "{:}", "\\{", "{a: }{"]) {
      expect(() => parseInlineAtoms(source)).not.toThrow();
    }
  });
});
