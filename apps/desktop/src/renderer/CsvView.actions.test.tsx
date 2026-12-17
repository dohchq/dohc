// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { deferred } from "../testing/deferred";
import { CsvView } from "./CsvView";
import { documentVersionKey } from "./documentVersionKey";
import { resetOrphanedDrafts } from "./orphanedDrafts";
import {
  acquireSharedLocalDocument,
  resetSharedLocalDocumentsForTests,
} from "./sharedLocalDocument";
import { ConnectionNotices } from "./shell/connectionNotices";
import { errorDetails } from "./shell/copyDetails";
import { useShellError } from "./shell/useShellError";
import type { ReportButtonError } from "./collections/useAutomationButtons";

// What a view's onError gets from its notice owner: no kind, and an identity
// when the view names what failed.
const buttonError =
  (shell: ReturnType<typeof useShellError>): ReportButtonError =>
  (fallback, error, retry, identity) =>
    shell.reportShellError(fallback, error, retry, undefined, identity);

type ImportResult = Awaited<ReturnType<DohcDesktopBridge["importToDatabase"]>>;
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

function Shell(props: {
  children: (
    onError: ReportButtonError,
    onNotice: ReturnType<typeof useShellError>["showSuccessNotice"],
  ) => ReactNode;
}) {
  const shell = useShellError("ws-1");
  return (
    <>
      <ConnectionNotices
        notices={shell.shellErrors.map((error) => ({
          id: error.id,
          message: error.message,
          copy: { report: errorDetails(error.details ?? []) },
          atMs: error.atMs,
          canRetry: error.retry !== null,
          seen: error.seen,
          tone: error.tone,
          actionLabel: error.action?.label,
        }))}
        reportFailure={shell.reportShellFailure}
        onRetry={shell.retryShellError}
        onAction={shell.runShellErrorAction}
        onHide={shell.hideShellError}
        onDismiss={shell.dismissShellError}
      />
      {props.children(buttonError(shell), shell.showSuccessNotice)}
    </>
  );
}

const importResult = (path: string): ImportResult => ({
  operationId: "dohc-operation:test-import",
  path,
  tableName: "data",
  rowCount: 1,
});
// What the renderer receives when main's import rejects: Electron prefixes
// the channel to the error's text.
const importRejected = (text: string) =>
  new Error(`Error invoking remote method 'desktop:import-to-database': Error: ${text}`);
const mode = (name: "Table" | "Raw") =>
  within(screen.getByRole("radiogroup", { name: "Show as" })).getByRole("radio", { name });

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

  it.each([
    ["read-only", { readOnly: true }, "This file is shared with you to read.", "Read-only"],
    [
      "too large",
      { truncated: true },
      "This file is too large to edit in dohc.",
      "Too large to edit",
    ],
  ])(
    "shows a %s table with its mark, without add controls, and with Import disabled",
    (_, lock, title, label) => {
      render(
        <CsvView {...csvFile("ws-1", "data.csv", "name\nAda")} {...lock} onOpenPath={vi.fn()} />,
      );

      const state = screen.getByTestId("csv-save-state");
      expect(state.className).not.toContain("sr-only");
      expect(state.textContent).toBe(label);
      expect(state.title).toBe(title);
      expect(screen.queryByTestId("csv-add-row")).toBeNull();
      expect(screen.queryByTestId("csv-add-column")).toBeNull();
      expect((screen.getByTestId("csv-import-sqlite") as HTMLButtonElement).disabled).toBe(true);
      expect(mode("Raw").hasAttribute("disabled")).toBe(false);
    },
  );

  it("reports a failed import as a toast and a Notices row with Try again, not in the view", async () => {
    const user = userEvent.setup();
    importToDatabase.mockRejectedValueOnce(importRejected("Database already exists: data.sqlite"));
    importToDatabase.mockResolvedValueOnce(importResult("data.sqlite"));
    const onOpenPath = vi.fn();
    render(
      <Shell>
        {(onError) => (
          <CsvView
            {...csvFile("ws-1", "data.csv", "name\nAda")}
            onOpenPath={onOpenPath}
            onError={onError}
          />
        )}
      </Shell>,
    );

    await user.click(screen.getByTestId("csv-import-sqlite"));
    const toast = await screen.findByTestId("workspace-shell-error");
    expect(
      within(toast).getByText(
        "dohc could not import this file to data.sqlite. That file already exists. Rename or move it, then try again.",
      ),
    ).toBeTruthy();
    expect(toast.textContent).not.toContain("Database already exists");
    expect(within(screen.getByTestId("view-csv")).queryByText(/already exists/)).toBeNull();
    expect(screen.queryByTestId("csv-import-error")).toBeNull();

    await user.click(screen.getByTestId("notice-center-toggle"));
    const notices = screen.getByRole("dialog", { name: "Notices" });
    expect(within(notices).getAllByText(/could not import this file to data\.sqlite/)).toHaveLength(
      1,
    );
    await user.click(within(notices).getByRole("button", { name: "Try again" }));
    expect(importToDatabase).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(onOpenPath).toHaveBeenCalledExactlyOnceWith("data.sqlite"));
  });

  it("runs no second import when an old row's Try again is pressed while an import runs", async () => {
    const user = userEvent.setup();
    const running = deferred<ImportResult>();
    importToDatabase.mockRejectedValueOnce(importRejected("Database already exists: data.sqlite"));
    importToDatabase.mockReturnValueOnce(running.promise);
    importToDatabase.mockResolvedValue(importResult("data.sqlite"));
    const onOpenPath = vi.fn();
    render(
      <Shell>
        {(onError) => (
          <CsvView
            {...csvFile("ws-1", "data.csv", "name\nAda")}
            onOpenPath={onOpenPath}
            onError={onError}
          />
        )}
      </Shell>,
    );

    const button = screen.getByTestId("csv-import-sqlite");
    await user.click(button);
    await screen.findByTestId("workspace-shell-error");
    await user.click(button);
    expect(button.getAttribute("aria-busy")).toBe("true");

    await user.click(screen.getByTestId("notice-center-toggle"));
    await user.click(
      within(screen.getByRole("dialog", { name: "Notices" })).getByRole("button", {
        name: "Try again",
      }),
    );
    expect(importToDatabase).toHaveBeenCalledTimes(2);
    expect(button.getAttribute("aria-busy")).toBe("true");

    await act(async () => running.resolve(importResult("data.sqlite")));
    expect(onOpenPath).toHaveBeenCalledWith("data.sqlite");
    expect(onOpenPath.mock.calls.every(([path]) => path === "data.sqlite")).toBe(true);
    expect(button.hasAttribute("aria-busy")).toBe(false);
  });

  it("drops an import answer that arrives after the view closed", async () => {
    const user = userEvent.setup();
    const answer = deferred<ImportResult>();
    importToDatabase.mockReturnValue(answer.promise);
    const onError = vi.fn();
    const onOpenPath = vi.fn();
    const view = render(
      <CsvView
        {...csvFile("ws-1", "data.csv", "name\nAda")}
        onOpenPath={onOpenPath}
        onError={onError}
      />,
    );

    await user.click(screen.getByTestId("csv-import-sqlite"));
    view.unmount();
    await act(async () => answer.reject(importRejected("Database already exists: data.sqlite")));
    expect(onError).not.toHaveBeenCalled();
    expect(onOpenPath).not.toHaveBeenCalled();
  });
});
