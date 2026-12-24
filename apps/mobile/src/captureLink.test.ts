import { expect, it } from "vitest";
import { captureShown, holdLinks, launchesCapture, routedLink } from "./captureLink";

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

it("knows the app started into capture until the form has shown or another link opens", () => {
  const starts = (link: string) => (routedLink(link, true), launchesCapture());
  expect(["dohc:///notices", "dohc://capture/extra", "dohc://captured"].map(starts)).toEqual([
    false,
    false,
    false,
  ]);
  expect(["dohc://capture", "dohc:///capture/", "dohc://capture?x=1"].map(starts)).toEqual([
    true,
    true,
    true,
  ]);
  routedLink("dohc://capture");
  expect(launchesCapture()).toBe(true);
  routedLink("dohc:///notices");
  expect(launchesCapture()).toBe(false);
  starts("dohc://capture");
  captureShown();
  expect(launchesCapture()).toBe(false);
  routedLink("dohc://capture");
  expect(launchesCapture()).toBe(false);
});
