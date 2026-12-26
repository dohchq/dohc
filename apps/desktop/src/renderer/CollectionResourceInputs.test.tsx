// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppBackendFile } from "@dohc/security-contract/app-backend";
import { CollectionAttachmentInput, CollectionRelationInput } from "./CollectionResourceInputs";
import { type CollectionResources } from "./transactionalCollectionResources";

const scope = {
  workspaceId: "workspace-a",
  datasetId: "dataset-a",
  revision: 2,
  revisionSha256: "a".repeat(64),
};
const field = {
  fieldId: "receipt",
  name: "Receipt",
  type: "attachment" as const,
  required: false,
  unique: false,
};
const stored: AppBackendFile = {
  fileId: "1234567890abcdef",
  name: "receipt.txt",
  byteLength: 3,
  contentType: "text/plain",
  sha256: "a".repeat(64),
};
afterEach(cleanup);
it("links the file error to the input and clears it on removal", () => {
  render(
    <CollectionAttachmentInput
      scope={scope}
      field={field}
      value={stored.fileId}
      onChange={vi.fn()}
      onError={vi.fn()}
      onBusy={vi.fn()}
      upload={vi.fn()}
    />,
  );
  const input = screen.getByLabelText("Receipt");
  fireEvent.change(input, { target: { files: [new File([], "empty.txt")] } });
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(input.getAttribute("aria-describedby")).toBe(
    screen.getByText("Choose a non-empty file.").id,
  );
  fireEvent.click(screen.getByRole("button", { name: "Remove file" }));
  expect(screen.queryByText("Choose a non-empty file.")).toBeNull();
  expect(input.hasAttribute("aria-invalid")).toBe(false);
});

it("distinguishes a failed read from no matches and keeps decimal relation keys", async () => {
  const resolve = vi
    .fn<NonNullable<CollectionResources["resolveRelation"]>>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({
      options: [
        { value: "", label: "Missing" },
        { value: 1.25, label: "Quarter" },
      ],
      hasMore: false,
    });
  const onError = vi.fn(),
    onChange = vi.fn();
  render(
    <CollectionRelationInput
      scope={scope}
      field={{ ...field, type: "relation", name: "Price" }}
      value={null}
      onError={onError}
      onChange={onChange}
      resolve={resolve}
    />,
  );
  await waitFor(() => expect(onError).toHaveBeenCalledOnce());
  expect(screen.queryByText("No records match your search.")).toBeNull();
  await act(async () => onError.mock.calls[0]![2]());
  expect(
    (await screen.findByRole<HTMLButtonElement>("button", { name: "Missing (empty key)" }))
      .disabled,
  ).toBe(true);
  fireEvent.click(await screen.findByRole("button", { name: "Quarter" }));
  expect(onChange).toHaveBeenCalledWith(1.25);
});
it("retires an earlier retry as soon as the search changes", async () => {
  const resolve = vi
    .fn<NonNullable<CollectionResources["resolveRelation"]>>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ options: [{ value: 1.5, label: "L".repeat(2001) }], hasMore: false });
  const onError = vi.fn(),
    onChange = vi.fn();
  render(
    <CollectionRelationInput
      scope={scope}
      field={{ ...field, type: "relation" }}
      value={null}
      onError={onError}
      onChange={onChange}
      resolve={resolve}
    />,
  );
  await waitFor(() => expect(onError).toHaveBeenCalledOnce());
  const input = screen.getByRole("searchbox");
  fireEvent.change(input, { target: { value: "L" } });
  await act(async () => onError.mock.calls[0]![2]());
  expect(resolve).toHaveBeenCalledOnce();
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.click(await screen.findByText("L".repeat(2001)));
  expect(resolve.mock.calls[1]![0].search).toBe("L");
  expect(onChange).toHaveBeenCalledWith(1.5);
});
it("rejects duplicate identities and links the selection limit to this search", async () => {
  const option = { value: 101, label: "Next" };
  const resolve = vi
    .fn<NonNullable<CollectionResources["resolveRelation"]>>()
    .mockResolvedValueOnce({ options: [option, option], hasMore: false })
    .mockResolvedValue({ options: [option], hasMore: false });
  const onError = vi.fn(),
    onChange = vi.fn();
  render(
    <CollectionRelationInput
      scope={scope}
      field={{
        ...field,
        type: "relation",
        relation: { datasetId: scope.datasetId, tableId: "items", fieldId: "n", many: true },
      }}
      value={Array.from({ length: 100 }, (_, i) => i)}
      onError={onError}
      onChange={onChange}
      resolve={resolve}
    />,
  );
  await waitFor(() => expect(onError).toHaveBeenCalledOnce());
  expect(screen.queryByText("Next")).toBeNull();
  await act(async () => onError.mock.calls[0]![2]());
  fireEvent.click(await screen.findByText("Next"));
  const input = screen.getByRole("searchbox");
  expect(input.getAttribute("aria-describedby")).toBe(
    screen.getByText("Choose up to 100 related records.").id,
  );
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(onChange).not.toHaveBeenCalled();
});
describe("Collection file controls", () => {
  it("uploads with an exact retry key and stages the server file ID until save", async () => {
    const upload = vi
      .fn<NonNullable<CollectionResources["uploadFile"]>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(stored);
    const onError = vi.fn(),
      onChange = vi.fn(),
      onBusy = vi.fn();
    render(
      <CollectionAttachmentInput
        scope={scope}
        field={field}
        value={null}
        onChange={onChange}
        onError={onError}
        onBusy={onBusy}
        upload={upload}
      />,
    );
    fireEvent.change(screen.getByLabelText("Receipt"), {
      target: { files: [new File(["abc"], "receipt.txt", { type: "text/plain" })] },
    });
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => onError.mock.calls[0]![2]());
    expect(upload.mock.calls[1]![0]).toEqual(upload.mock.calls[0]![0]);
    expect(upload.mock.calls[0]![0]).toMatchObject({ ...scope, fieldId: "receipt" });
    expect(onChange).toHaveBeenCalledWith(stored.fileId);
    expect(onBusy.mock.calls.map((call) => call[0])).toEqual([true, false, true, false]);
  });
});
