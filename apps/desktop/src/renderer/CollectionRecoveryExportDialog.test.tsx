// @vitest-environment jsdom
import { act, fireEvent, render, screen, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CollectionRecoveryExportDialog } from "./CollectionRecoveryExportDialog";

afterEach(cleanup);
it("explains private contents and keeps cancelled save dialogs reversible", async () => {
  const onExport = vi.fn(async () => null),
    onClose = vi.fn();
  render(
    <CollectionRecoveryExportDialog
      collectionName="Registrations"
      onExport={onExport}
      onClose={onClose}
      onSaved={vi.fn()}
      onError={vi.fn()}
    />,
  );
  expect(
    screen.getByText(/private record, upload, source file, history entry, and retry credential/),
  ).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save recovery file" }));
  });
  expect(onExport).toHaveBeenCalledOnce();
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onClose).toHaveBeenCalledOnce();
});
