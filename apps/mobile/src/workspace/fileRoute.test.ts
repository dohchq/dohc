import { parseQueryParams } from "expo-router/build/fork/getStateFromPath-forks";
import { useLocalSearchParams } from "expo-router/build/hooks/useLocalSearchParams";
import { resolveHref } from "expo-router/build/link/href";
import { LocalRouteParamsContext } from "expo-router/build/Route";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { fieldEditorRoute } from "../collections/collectionFields";
import { attachmentRoute, collectionRoute } from "../collections/collectionRoute";
import { fileRoute } from "./fileRoute";

/** What the screen a route opens reads from it. */
function received(route: { pathname: string; params: Record<string, string> }) {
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
  ["file-changes", "work/100%25 done.md", {}],
] as const)("a %s link names its workspace and its exact path", (screen, path, also) => {
  expect(received(fileRoute(screen, "ws-1", path))).toEqual({ workspace: "ws-1", path, ...also });
});

it("keeps the object, heading and store instance a link names", () => {
  const to = { objectId: "obj%2D1", heading: "50%25 off", instance: 4, since: "m%2D1" };
  expect(received(fileRoute("page", "ws-1", "a.md", to))).toMatchObject({
    workspace: "ws-1",
    path: "a.md",
    ...to,
    instance: "4",
  });
});

it("keeps the home and exact IDs of a list and its attachments", () => {
  const workspace = "home%2D1";
  const file = {
    datasetId: "list",
    tableId: "people",
    fieldId: "photo",
    fileId: "a",
    name: "50%25.jpg",
  };
  expect(received(collectionRoute(workspace, file.datasetId))).toEqual({ workspace, id: "list" });
  expect(received(collectionRoute(workspace, file.datasetId, file.tableId))).toEqual({
    workspace,
    id: "list",
    table: "people",
  });
  for (const recordId of ["0", 0, "a%20b"]) {
    expect(received(attachmentRoute(workspace, { ...file, recordId }))).toEqual({
      workspace,
      ...file,
      recordId: String(recordId),
      ...(recordId === 0 ? { recordIdNum: "1" } : {}),
    });
  }
});

it.each(["Save 50%25 now", "100%", "%22", "%7B", ["a%20b"]])(
  "gives the field editor the value %j exactly as it was entered",
  (value) => {
    const { value: sent } = received(fieldEditorRoute("discount", value)) as { value: string };
    expect(JSON.parse(sent)).toEqual(value);
  },
);
