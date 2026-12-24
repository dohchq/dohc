import { parseQueryParams } from "expo-router/build/fork/getStateFromPath-forks";
import { useLocalSearchParams } from "expo-router/build/hooks/useLocalSearchParams";
import { resolveHref } from "expo-router/build/link/href";
import { LocalRouteParamsContext } from "expo-router/build/Route";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { fieldEditorRoute } from "../collections/collectionFields";
import { fileRoute } from "./fileRoute";

/** What the screen a route opens reads from it. */
function received(route: ReturnType<typeof fileRoute | typeof fieldEditorRoute>) {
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

it("a page link names its workspace and its exact path", () => {
  const path = "work/100%25 done.md";
  expect(received(fileRoute("page", "ws-1", path))).toEqual({
    workspace: "ws-1",
    path,
    t0: expect.stringMatching(/^\d+$/),
  });
});

it.each(["Save 50%25 now", "100%"])(
  "gives the field editor the value %j exactly as it was entered",
  (value) => {
    const { value: sent } = received(fieldEditorRoute("discount", value)) as { value: string };
    expect(JSON.parse(sent)).toEqual(value);
  },
);
