import { parseQueryParams } from "expo-router/build/fork/getStateFromPath-forks";
import { useLocalSearchParams } from "expo-router/build/hooks/useLocalSearchParams";
import { resolveHref } from "expo-router/build/link/href";
import { LocalRouteParamsContext } from "expo-router/build/Route";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { documentCollectionRoute } from "./documentCollectionRoute";

it("names the workspace that showed the Collection, percent sequences kept", () => {
  const route = documentCollectionRoute("ws-1", "work/Clients 100%25");
  const received: unknown[] = [];
  function Destination() {
    received.push(useLocalSearchParams());
    return null;
  }
  const value = parseQueryParams(resolveHref(route), { name: route.pathname });
  renderToStaticMarkup(
    createElement(LocalRouteParamsContext, { value }, createElement(Destination)),
  );
  expect(received).toEqual([{ workspace: "ws-1", path: "work/Clients 100%25" }]);
});
