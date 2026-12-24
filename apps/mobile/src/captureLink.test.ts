import { expect, it } from "vitest";
import { captureShown, holdLinks, launchedWith, launchesCapture, routedLink } from "./captureLink";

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

it("knows the app started into capture until the form has shown", () => {
  launchedWith("dohc:///notices");
  expect(launchesCapture()).toBe(false);
  launchedWith("dohc://capture");
  expect(launchesCapture()).toBe(true);
  captureShown();
  expect(launchesCapture()).toBe(false);
});
