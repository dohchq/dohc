import { parseQueryParams } from "expo-router/build/fork/getStateFromPath-forks";
import { useLocalSearchParams } from "expo-router/build/hooks/useLocalSearchParams";
import { resolveHref } from "expo-router/build/link/href";
import { LocalRouteParamsContext } from "expo-router/build/Route";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { fileRoute } from "./fileRoute";

/** What the screen a route opens reads from it. */
function received(route: ReturnType<typeof fileRoute>) {
  const seen: unknown[] = [];
  function Destination() {
    seen.push(useLocalSearchParams());
    return null;
  }
  const value = parseQueryParams(resolveHref(route), { name: route.pathname });
  renderToStaticMarkup(
    createElement(LocalRouteParamsContext, { value }, createElement(Destination)),
  );
  expect(seen).toHaveLength(1);
  return seen[0];
}

it.each([
  ["page", "work/100%25 done.md", { t0: expect.stringMatching(/^\d+$/) }],
  ["sketch", "work/My%20plan.excalidraw", {}],
  ["file", "work/My%20Report.pdf", {}],
  ["document-collection", "work/Clients 100%25", {}],
] as const)("a %s link names its workspace and its exact path", (screen, path, also) => {
  expect(received(fileRoute(screen, "ws-1", path))).toEqual({ workspace: "ws-1", path, ...also });
});

it("keeps the object and the heading a link names", () => {
  expect(
    received(fileRoute("page", "ws-1", "a.md", { objectId: "obj%2D1", heading: "50%25 off" })),
  ).toMatchObject({ workspace: "ws-1", path: "a.md", objectId: "obj%2D1", heading: "50%25 off" });
});
