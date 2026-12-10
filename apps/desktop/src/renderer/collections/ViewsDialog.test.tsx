// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CollectionSchema } from "@dohc/workspace-contracts";
import { ViewsDialog } from "./ViewsDialog";

const schema: CollectionSchema = {
  name: null,
  description: null,
  fields: [{ name: "Status", type: "text" }],
  views: [
    { name: "Board", kind: "table", groupBy: null, sort: [], visibleFields: null, dateField: null },
  ],
};

afterEach(cleanup);

it("deletes a view at once and hands the page the view and its place", async () => {
  const apply = vi.fn(async (mutate: (schema: CollectionSchema) => CollectionSchema) => {
    mutate(schema);
    return null;
  });
  const onDeleted = vi.fn();
  render(
    <ViewsDialog
      schema={schema}
      apply={apply}
      onClose={vi.fn()}
      onRenamed={vi.fn()}
      onDeleted={onDeleted}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Delete view Board" }));
  await waitFor(() => expect(onDeleted).toHaveBeenCalledExactlyOnceWith(schema.views[0], 0));
  expect(apply).toHaveBeenCalledOnce();
});
