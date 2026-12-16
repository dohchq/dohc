import { expect, it } from "vitest";
import type { LinksConnectionsResult } from "@dohc/workspace-contracts/links";
import { canvasConnections } from "./CanvasData";

it("shows requested links but offers saved records only for approved connections or placed tables", () => {
  const graph: LinksConnectionsResult = {
    scope: "workspace",
    complete: true,
    mountsCovered: true,
    records: [],
    nodes: [
      { kind: "app", path: "order", title: "Counter", id: "app", entryPath: null },
      { kind: "app", path: "reports", title: "Reports", id: "other", entryPath: null },
      ...["items", "requests", "private"].map((id) => ({
        kind: "dataset" as const,
        id,
        path: id + "/dataset.json",
        datasetId: id,
        firstTableId: null,
        title: id,
      })),
    ],
    edges: [
      { source: "app", target: "items", kind: "app-uses-data", approval: "approved" },
      { source: "app", target: "requests", kind: "app-uses-data", approval: "requested" },
      { source: "other", target: "private", kind: "app-uses-data", approval: "approved" },
    ],
  };
  const { links, datasets } = canvasConnections(
    graph,
    [
      { kind: "app", path: "order" },
      { kind: "table", path: "people/dataset.json", datasetId: "people", tableId: "contacts" },
    ],
    "room",
  );
  expect(links.map((l) => [l.target.title, l.label])).toEqual([
    ["items", "Uses"],
    ["requests", "Requests access to"],
  ]);
  expect([...datasets]).toEqual(["people", "items"]);
});
