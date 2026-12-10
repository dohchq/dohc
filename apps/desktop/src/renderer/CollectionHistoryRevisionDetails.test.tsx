// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { CollectionHistoryRevisionDetails } from "./CollectionHistoryRevisionDetails";
import { deferred } from "../testing/deferred";

afterEach(cleanup);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Registrations",
  schemaPath: "registrations/schema.sql",
  operationsPath: "registrations/rules.js",
  tables: [
    {
      tableId: id(2),
      name: "Registrations",
      sqlName: "registrations",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
      ],
    },
  ],
  operations: [
    {
      operationId: id(4),
      name: "read",
      label: "Read",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3)],
    },
  ],
};
const version = (revision: number) => ({
  schemaSql: "schema",
  operationSource: `saved rules ${revision}`,
  revision: describeDatasetRevision({
    definition,
    revision,
    schemaSql: "schema",
    operationSource: `saved rules ${revision}`,
  }),
});
const before = version(1),
  after = version(2);
it("discards pending source replies when History closes and does not run stale retries", async () => {
  const pending = deferred<ReturnType<typeof version>>(),
    error = vi.fn(),
    load = vi.fn(() => pending.promise);
  const view = render(
    <CollectionHistoryRevisionDetails
      beforeHash={before.revision.revisionSha256}
      afterHash={after.revision.revisionSha256}
      onLoadRevision={load}
      onError={error}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Compare change" }));
  view.unmount();
  expect(load.mock.calls[0]?.length).toBe(2);
  await act(async () => pending.reject(new Error("Offline")));
  expect(error).not.toHaveBeenCalled();
});
