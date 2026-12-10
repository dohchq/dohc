import { expect, it } from "vitest";
import { isLinkEndpointPath } from "./linkEndpointPath";

it("classifies every served link route, including decoded route segments", () => {
  const publication = "a".repeat(64);
  const blob = "b".repeat(64);
  const paths = [
    "/sync/link-exchange",
    "/sync/link-refresh",
    "/sync/link-handoff",
    "/sync/link-redeem",
    "/sync/link/share",
    "/sync/link/current",
    "/sync/link/log",
    "/sync/link/discussion",
    "/sync/link/discussion/activity",
    "/sync/link/collection-writes",
    `/sync/link/blobs/${blob}`,
    "/sync/link/app-publications",
    `/sync/link/app-publications/${publication}`,
    `/sync/link/app-publications/${publication}/collection`,
    `/sync/link/app-publications/${publication}/blobs/${blob}`,
    ...["invoke", "upload", "file", "attempt", "events"].map(
      (action) => `/sync/link/app-publications/${publication}/backend/${action}`,
    ),
    "/sync/live/link-tickets",
    "/sync/live/link-session",
    "/sync/live/link-document",
    "/sync/live/link-document-state",
    "/sync/%6cink/share",
    "/sync/link%2Dexchange",
    "/sync/link-refresh/",
    "/sync//link/current",
  ];
  for (const path of paths) expect(isLinkEndpointPath(path), path).toBe(true);
});

it.each([
  "/sync/link/app-publications/invalid",
  `/sync/link/app-publications/${"a".repeat(64)}/unknown`,
  `/sync/link/app-publications/${"a".repeat(64)}/backend/activate`,
  `/sync/link/app-publications/${"a".repeat(64)}/blobs/invalid`,
  "/sync/link-lane-owner/app-publications",
  `/sync/owner/app-publications/${"a".repeat(64)}/backend/invoke`,
  "/sync/link%/share",
])("does not classify unserved link paths or owner routes as link routes: %s", (path) => {
  expect(isLinkEndpointPath(path)).toBe(false);
});
