import { expect, it } from "vitest";
import { fromThisOrigin, fromThisSite } from "./fetchSite";

it.each([
  // Sec-Fetch-Site, fromThisSite, fromThisOrigin
  [null, true, true],
  ["same-origin", true, true],
  ["same-site", true, false],
  ["cross-site", false, false],
  ["none", true, false],
  ["", true, false],
  ["Cross-Site", true, false],
  ["same-origin, cross-site", true, false],
] as const)("Sec-Fetch-Site %j: this site %s, this origin %s", (site, thisSite, thisOrigin) => {
  const request = new Request(
    "https://share.example.test/",
    site === null ? {} : { headers: { "sec-fetch-site": site } },
  );
  expect([fromThisSite(request), fromThisOrigin(request)]).toEqual([thisSite, thisOrigin]);
});
