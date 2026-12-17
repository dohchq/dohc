// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { DohcDesktopBridge } from "../../ipc/bridgeContract";
import type { DocumentPreviewResult } from "../../ipc/documentPreview";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { DocumentPreview } from "./DocumentPreview";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function preview(workspaceId: string, path: string, revision = 0) {
  return (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <DocumentPreview {...{ workspaceId, path, revision }} />
    </WorkspaceSessionProvider>
  );
}

it("shows sheet values, preserves literal text and distinguishes missing results from zero", async () => {
  const user = userEvent.setup();
  vi.stubGlobal("dohcDesktop", {
    readDocumentPreview: async () => ({
      kind: "excel",
      sheets: [
        { name: "Expenses", columns: 2, rows: [["0", null]] },
        { name: "Stalls", columns: 1, rows: [["<a>Liz</a>"]] },
      ],
    }),
  });
  render(preview("A", "Expenses.xlsx"));
  expect(await screen.findByText("Result unavailable")).toBeTruthy();
  expect(screen.getByText("0")).toBeTruthy();
  await user.selectOptions(screen.getByRole("combobox", { name: "Sheet" }), "Stalls");
  expect(screen.getByRole("table", { name: "Stalls" })).toBeTruthy();
  expect(screen.getByText("<a>Liz</a>")).toBeTruthy();
  expect(screen.queryByText("Result unavailable")).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
});

it("clears old text immediately and drops an interrupted reply after a workspace switch", async () => {
  const late = Promise.withResolvers<DocumentPreviewResult>();
  const cancelled = Promise.withResolvers<void>();
  const readDocumentPreview: DohcDesktopBridge["readDocumentPreview"] = async (input) => {
    if ("cancel" in input) {
      cancelled.resolve();
      return { kind: "cancelled" };
    }
    if (input.workspaceId === "B") return late.promise;
    return { kind: "word", legacy: false, blocks: [{ text: input.workspaceId, heading: 2 }] };
  };
  vi.stubGlobal("dohcDesktop", { readDocumentPreview });
  const view = render(preview("A", "Plan.docx"));
  expect(await screen.findByRole("heading", { name: "A", level: 2 })).toBeTruthy();
  view.rerender(preview("B", "Plan.docx"));
  expect(screen.queryByText("A")).toBeNull();
  view.rerender(preview("C", "Plan.docx"));
  await cancelled.promise;
  await act(async () =>
    late.resolve({ kind: "word", legacy: false, blocks: [{ text: "B", heading: 2 }] }),
  );
  expect(await screen.findByRole("heading", { name: "C" })).toBeTruthy();
  expect(screen.queryByText("B")).toBeNull();
});

it("offers Open for a legacy document and recovers after the original application fails", async () => {
  const user = userEvent.setup();
  const open = vi
    .fn()
    .mockRejectedValueOnce(new Error("No application found."))
    .mockResolvedValue(undefined);
  vi.stubGlobal("dohcDesktop", {
    readDocumentPreview: async () => ({
      kind: "word",
      legacy: true,
      blocks: [{ text: "Take these notes", heading: 0 }],
    }),
    openFileExternally: open,
  });
  render(preview("home", "Notes.doc"));
  expect(await screen.findByText("Take these notes")).toBeTruthy();
  expect(screen.getByText("Formatting not shown")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Open" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Open" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(open).toHaveBeenLastCalledWith({ workspaceId: "home", relativePath: "Notes.doc" });
});

it("discards a reader error if the next attempt loses access", async () => {
  const user = userEvent.setup();
  const readDocumentPreview = vi
    .fn()
    .mockResolvedValueOnce({ kind: "error", message: "Damaged document." })
    .mockRejectedValueOnce(new Error("Access denied."));
  vi.stubGlobal("dohcDesktop", { readDocumentPreview });
  render(preview("home", "Notes.doc"));
  await user.click(await screen.findByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Access denied.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
});

it("offers Open and Try again when the PDF reader encounters a password", async () => {
  const user = userEvent.setup();
  const open = vi.fn().mockResolvedValue(undefined);
  const readDocumentPreview = vi
    .fn()
    .mockResolvedValueOnce({ kind: "pdf", bytes: new Uint8Array([1]) })
    .mockRejectedValueOnce(new Error("Access denied."));
  vi.stubGlobal("dohcDesktop", { readDocumentPreview, openFileExternally: open });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "Worker",
    class {
      onmessage?: (event: { data: { error: string } }) => void;
      postMessage() {
        this.onmessage?.({ data: { error: "Password-protected PDF." } });
      }
      terminate() {}
    },
  );
  render(preview("home", "Pass.pdf"));
  expect(await screen.findByText("Password-protected PDF.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Open" }));
  expect(open).toHaveBeenCalledWith({ workspaceId: "home", relativePath: "Pass.pdf" });
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Access denied.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
});

it("keeps the chosen sheet while a saved change reads again, and clamps when sheets go away", async () => {
  const user = userEvent.setup();
  let sheets = [
    { name: "Expenses", columns: 1, rows: [["Rent"]] },
    { name: "Stalls", columns: 1, rows: [["Liz"]] },
  ];
  const next = Promise.withResolvers<void>();
  const readDocumentPreview = vi.fn(async () => ({ kind: "excel", sheets }));
  vi.stubGlobal("dohcDesktop", { readDocumentPreview });
  const view = render(preview("home", "Fair.xlsx"));
  await user.selectOptions(await screen.findByRole("combobox", { name: "Sheet" }), "Stalls");
  sheets = [
    { name: "Expenses", columns: 1, rows: [["Rent"]] },
    { name: "Stalls", columns: 1, rows: [["Sam"]] },
  ];
  readDocumentPreview.mockImplementationOnce(async () => {
    await next.promise;
    return { kind: "excel", sheets };
  });
  view.rerender(preview("home", "Fair.xlsx", 1));
  await waitFor(() => expect(readDocumentPreview).toHaveBeenCalledTimes(2));
  expect(screen.queryByText("Opening…")).toBeNull();
  expect(screen.getByText("Liz")).toBeTruthy();
  await act(async () => next.resolve());
  expect(await screen.findByText("Sam")).toBeTruthy();
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Sheet" }).value).toBe("1");
  sheets = [{ name: "Expenses", columns: 1, rows: [["Rent"]] }];
  view.rerender(preview("home", "Fair.xlsx", 2));
  expect(await screen.findByRole("table", { name: "Expenses" })).toBeTruthy();
});

it("re-attaches PDF resize observation and renders after a fixed revision clears an error", async () => {
  let width = 0;
  const widthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => width,
  });
  const observed: Element[] = [];
  const renderCalls: unknown[] = [];
  const readDocumentPreview = vi
    .fn()
    .mockResolvedValueOnce({ kind: "pdf", bytes: new Uint8Array([1]) })
    .mockResolvedValueOnce({ kind: "pdf", bytes: new Uint8Array([2]) });
  vi.stubGlobal("dohcDesktop", { readDocumentPreview });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(element: Element) {
        observed.push(element);
      }
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "Worker",
    class {
      onmessage?: (event: { data: { error: string } | { pages: number } }) => void;
      postMessage(message: { bytes?: Uint8Array; page?: number }) {
        if ("bytes" in message && message.bytes) {
          this.onmessage?.({
            data: message.bytes[0] === 1 ? { error: "Corrupt PDF." } : { pages: 2 },
          });
        } else {
          renderCalls.push(message);
        }
      }
      terminate() {}
    },
  );
  try {
    const view = render(preview("home", "Broken.pdf", 0));
    expect(await screen.findByText("Corrupt PDF.")).toBeTruthy();
    width = 600;
    view.rerender(preview("home", "Broken.pdf", 1));
    await waitFor(() => expect(renderCalls).toHaveLength(1));
    expect(observed).toHaveLength(2);
    expect(observed[1]).not.toBe(observed[0]);
  } finally {
    if (widthDescriptor)
      Object.defineProperty(HTMLElement.prototype, "clientWidth", widthDescriptor);
  }
});
