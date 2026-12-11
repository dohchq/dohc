// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppBackendFile } from "@dohc/security-contract/app-backend";
import { deferred } from "../testing/deferred";
import { CollectionAttachmentCell, CollectionAttachmentInput } from "./CollectionResourceInputs";
import {
  downloadCollectionFile,
  type CollectionResources,
} from "./transactionalCollectionResources";
import { DeleteCollectionRecordDialog } from "./DeleteCollectionRecordDialog";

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
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
        disabled={false}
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
  it("aborts an upload after unmount and cannot apply its returned ID", async () => {
    const pending = deferred<AppBackendFile>(),
      onChange = vi.fn(),
      onError = vi.fn();
    const upload = vi.fn<NonNullable<CollectionResources["uploadFile"]>>(() => pending.promise);
    const result = render(
      <CollectionAttachmentInput
        scope={scope}
        field={field}
        value={null}
        disabled={false}
        onChange={onChange}
        onError={onError}
        onBusy={vi.fn()}
        upload={upload}
      />,
    );
    fireEvent.change(screen.getByLabelText("Receipt"), {
      target: { files: [new File(["abc"], "receipt.txt")] },
    });
    result.unmount();
    expect(upload.mock.calls[0]![1].aborted).toBe(true);
    await act(async () => pending.resolve(stored));
    expect(onChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
  it("downloads returned bytes through a blob URL and revokes it", async () => {
    const createObjectURL = vi.fn((_blob: Blob) => "blob:verified-file"),
      revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      expect(this.download).toBe("receipt.txt");
      expect(this.href).toBe("blob:verified-file");
    });
    const read = vi.fn<NonNullable<CollectionResources["readFile"]>>(async () => ({
      file: stored,
      bytes: Uint8Array.from([97, 98, 99]),
    }));
    render(
      <CollectionAttachmentCell
        scope={scope}
        fieldName="Receipt"
        fileId={stored.fileId}
        disabled={false}
        read={read}
        onError={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Download Receipt" }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(read.mock.calls[0]![0]).toEqual({ ...scope, fileId: stored.fileId });
    expect(createObjectURL.mock.calls[0]![0]).toBeInstanceOf(Blob);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:verified-file");
    expect(() =>
      downloadCollectionFile(stored.fileId, {
        file: { ...stored, fileId: "differentfile12345" },
        bytes: Uint8Array.from([97, 98, 99]),
      }),
    ).toThrow("invalid file");
  });
});

it("requires a visible delete confirmation without promising record restoration", () => {
  const onConfirm = vi.fn(),
    onCancel = vi.fn();
  render(
    <DeleteCollectionRecordDialog
      collectionName="Registrations"
      recordId={1}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />,
  );
  expect(screen.getByRole("dialog").textContent).toContain("This cannot be undone.");
  expect(onConfirm).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Delete record" }));
  expect(onConfirm).toHaveBeenCalledOnce();
});
