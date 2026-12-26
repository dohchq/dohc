// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { CsvView } from "./CsvView";
import { documentVersionKey } from "./documentVersionKey";
import { resetOrphanedDrafts } from "./orphanedDrafts";
import {
  acquireSharedLocalDocument,
  resetSharedLocalDocumentsForTests,
} from "./sharedLocalDocument";
const importToDatabase = vi.fn<DohcDesktopBridge["importToDatabase"]>();
const writeWorkspaceText = vi.fn<DohcDesktopBridge["writeWorkspaceText"]>();
const releases: Array<() => void> = [];
const buffers: Array<ReturnType<typeof acquireSharedLocalDocument>["buffer"]> = [];

function csvFile(workspaceId: string, path: string, body: string) {
  const { buffer, release } = acquireSharedLocalDocument(
    documentVersionKey(workspaceId, path, undefined),
  );
  releases.push(release);
  buffers.push(buffer);
  const contentReadTicket = buffer.beginRead();
  const contentHash = `${path}-hash`;
  buffer.initializeRead(body, contentHash, contentReadTicket);
  return {
    workspaceId,
    path,
    body,
    contentHash,
    contentReadTicket,
    contentRequestId: 1,
    latestContentRequestId: 1,
    switchReadPending: false,
    switchUnresyncedRef: { current: false },
    refreshAfterConflict: vi.fn(),
    localBuffer: buffer,
  };
}

describe("CSV view actions", () => {
  beforeEach(() => {
    writeWorkspaceText.mockResolvedValue({ status: "written", contentHash: "hash-2" });
    vi.stubGlobal("dohcDesktop", {
      platform: "win32",
      importToDatabase,
      writeWorkspaceText,
      onEngineYDocSaveState: () => () => {},
      getUpdateState: () => new Promise(() => {}),
      onUpdateState: () => () => {},
    });
  });

  afterEach(async () => {
    // A closing view writes its last edit; wait for it before the bridge goes.
    await act(async () => {
      cleanup();
      await Promise.all(buffers.splice(0).map((buffer) => buffer.settled()));
    });
    for (const release of releases.splice(0)) release();
    resetSharedLocalDocumentsForTests();
    resetOrphanedDrafts();
    vi.unstubAllGlobals();
    importToDatabase.mockReset();
    writeWorkspaceText.mockReset();
  });

  it("keeps inch marks, row boundaries and line endings when editing a table", async () => {
    const user = userEvent.setup();
    const text = 'size,count\r\n12",1\r\n"6""",2\r\n';
    const view = render(<CsvView {...csvFile("ws-1", "sizes.csv", text)} />);
    await user.type(screen.getByLabelText("Row 2 column 2"), "00");
    view.unmount();
    await buffers[0]!.settled();
    expect(writeWorkspaceText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'size,count\r\n"12""",1\r\n"6""",200\r\n' }),
    );
  });

  it("keeps raw edits when editing the table again", async () => {
    const user = userEvent.setup();
    const view = render(<CsvView {...csvFile("ws-1", "data.csv", "name,count\nAda,1")} />);
    await user.click(screen.getByLabelText("CSV text"));
    fireEvent.change(screen.getByTestId("csv-raw-editor"), {
      target: { value: "name,count\nGrace,1" },
    });
    await user.click(screen.getByLabelText("Table"));
    await user.type(screen.getByLabelText("Row 1 column 2"), "0");
    view.unmount();
    await buffers[0]!.settled();
    expect(writeWorkspaceText).toHaveBeenCalledWith(
      expect.objectContaining({ text: "name,count\nGrace,10" }),
    );
  });

  it("keeps a byte-order mark outside a quoted header across repeated edits", async () => {
    const user = userEvent.setup();
    const text = '\uFEFF"Last, First",age\r\nAda,2\r\n';
    const view = render(<CsvView {...csvFile("ws-1", "data.csv", text)} />);
    await user.type(screen.getByLabelText("Row 1 column 2"), "00");
    view.unmount();
    await buffers[0]!.settled();
    expect(writeWorkspaceText).toHaveBeenCalledWith(
      expect.objectContaining({ text: '\uFEFF"Last, First",age\r\nAda,200\r\n' }),
    );
  });

  it("offers import only for an editable workspace CSV", () => {
    const props = {
      ...csvFile("ws-1", "sizes.csv", "size\n" + "12\n".repeat(501)),
      onOpenPath: vi.fn(),
      csvSource: "workspace-file" as const,
    };
    const view = render(<CsvView {...props} />);
    expect(screen.getByTestId("csv-bound-import")).toBeTruthy();
    view.rerender(<CsvView {...props} readOnly />);
    expect(screen.queryByTestId("csv-bound-import")).toBeNull();
  });

  it("restores a deleted row or column via Undo without clobbering edits made afterward", async () => {
    const user = userEvent.setup();
    const notices: Array<{ message: string; onUndo?: () => void }> = [];
    render(
      <CsvView
        {...csvFile("ws-1", "data.csv", "name,count\nAda,1\nGrace,2")}
        onNotice={(message, onUndo) => {
          notices.push({ message, onUndo });
        }}
      />,
    );

    await user.click(screen.getByLabelText("Delete row 1"));
    expect((screen.getByLabelText("Row 1 column 1") as HTMLInputElement).value).toBe("Grace");
    expect(notices.at(-1)?.message).toBe('Deleted "Ada".');

    // Edit the surviving row before undoing the deletion.
    const surviving = screen.getByLabelText("Row 1 column 1") as HTMLInputElement;
    await user.clear(surviving);
    await user.type(surviving, "Grace Hopper");

    act(() => notices.at(-1)?.onUndo?.());
    expect((screen.getByLabelText("Row 1 column 1") as HTMLInputElement).value).toBe("Ada");
    expect((screen.getByLabelText("Row 2 column 1") as HTMLInputElement).value).toBe(
      "Grace Hopper",
    );

    // Same check for column deletion + subsequent edit + Undo.
    await user.click(screen.getByLabelText("Delete column 2"));
    expect(screen.queryByLabelText("Header column 2")).toBeNull();
    expect(notices.at(-1)?.message).toBe('Deleted column "count".');
    const row1Name = screen.getByLabelText("Row 1 column 1") as HTMLInputElement;
    await user.clear(row1Name);
    await user.type(row1Name, "Ada Lovelace");

    act(() => notices.at(-1)?.onUndo?.());
    expect((screen.getByLabelText("Row 1 column 1") as HTMLInputElement).value).toBe(
      "Ada Lovelace",
    );
    expect((screen.getByLabelText("Row 1 column 2") as HTMLInputElement).value).toBe("1");
    expect((screen.getByLabelText("Row 2 column 2") as HTMLInputElement).value).toBe("2");
  });

  it("preserves extra columns beyond the 500-row preview on delete and Undo", async () => {
    const user = userEvent.setup();
    const notices: Array<{ message: string; onUndo?: () => void }> = [];
    const lines = ["name"];
    for (let index = 1; index <= 500; index++) lines.push(`row${index}`);
    lines.push("Grace,Tokyo");
    const original = lines.join("\n");
    const file = csvFile("ws-1", "wide-tail.csv", original);
    render(
      <CsvView
        {...file}
        onNotice={(message, onUndo) => {
          notices.push({ message, onUndo });
        }}
      />,
    );

    await user.click(screen.getByLabelText("Delete row 1"));
    const afterDelete = file.localBuffer.getSnapshot().body.split("\n");
    expect(afterDelete[0]).toBe("name");
    expect(afterDelete[1]).toBe("row2");
    expect(afterDelete.at(-1)).toBe("Grace,Tokyo");

    act(() => notices.at(-1)?.onUndo?.());
    expect(file.localBuffer.getSnapshot().body).toBe(original);
  });

  it("keeps ragged short rows unpadded and round-trip safe across column and row edits", async () => {
    const user = userEvent.setup();
    const notices: Array<{ message: string; onUndo?: () => void }> = [];
    const raggedOriginal = "a,b,c\n1\n2,3,\n4,5,6";
    const ragged = csvFile("ws-1", "ragged.csv", raggedOriginal);
    render(
      <CsvView
        {...ragged}
        onNotice={(message, onUndo) => {
          notices.push({ message, onUndo });
        }}
      />,
    );

    await user.click(screen.getByLabelText("Delete row 3"));
    expect(ragged.localBuffer.getSnapshot().body).toBe("a,b,c\n1\n2,3,");
    act(() => notices.at(-1)?.onUndo?.());
    expect(ragged.localBuffer.getSnapshot().body).toBe(raggedOriginal);

    await user.click(screen.getByLabelText("Delete column 2"));
    const row1Col2 = screen.getByLabelText("Row 1 column 2") as HTMLInputElement;
    await user.type(row1Col2, "z");
    act(() => notices.at(-1)?.onUndo?.());
    expect(ragged.localBuffer.getSnapshot().body).toBe("a,b,c\n1,,z\n2,3,\n4,5,6");
  });
});
