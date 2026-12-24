import { expect, it } from "vitest";
import { holdLinks, routedLink } from "./captureLink";

it("leaves an open sheet in place when the capture shortcut is picked", () => {
  expect(routedLink("dohc://capture")).toBe("dohc://capture");
  const ends = [holdLinks(), holdLinks()];
  expect([routedLink("dohc://capture"), routedLink("dohc:///capture?x=1")]).toEqual(["", ""]);
  expect(routedLink("dohc:///notices")).toBe("dohc:///notices");
  expect(routedLink("dohc://captured")).toBe("dohc://captured");
  ends[0]!();
  expect(routedLink("dohc://capture")).toBe("");
  ends[1]!();
  expect(routedLink("dohc://capture")).toBe("dohc://capture");
});
