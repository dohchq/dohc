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
  for (const link of [
    "dohc:///notices",
    "dohc://capture/extra",
    "dohc://CAPTURE",
    "dohc://captured",
  ])
    expect(starts(link)).toBe(false);
  for (const link of ["dohc://capture", "dohc:///capture/", "dohc://capture?x=1"])
    expect(starts(link)).toBe(true);
  // Neither the same link again nor one an open sheet holds back ends it.
  routedLink("dohc://capture");
  const end = holdLinks();
  routedLink("dohc://capture/extra");
  end();
  expect(launchesCapture()).toBe(true);
  for (const link of ["dohc:///notices", "dohc://capture/extra"]) {
    starts("dohc://capture");
    routedLink(link);
    expect(launchesCapture()).toBe(false);
  }
  starts("dohc://capture");
  captureShown();
  expect(launchesCapture()).toBe(false);
  routedLink("dohc://capture");
  expect(launchesCapture()).toBe(false);
});
