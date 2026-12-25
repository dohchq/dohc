// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectionRecord } from "@dohc/workspace-contracts";
import type { AutomationButtonState } from "@dohc/automation-executor/automation-buttons";
import type {
  AutomationRunSettledEvent,
  ListAutomationButtonsResult,
  ListRecordButtonsResult,
  PressAutomationButtonResult,
  WorkspaceActivityEvent,
} from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { hearListAccount, resetListAccountForTests } from "../listAccount";
import { RecordButtonsRow } from "./RecordButtonsRow";
import {
  automationButtonsFor,
  disposeAutomationButtons,
  resetAutomationButtonsForTests,
  useAutomationButtons,
} from "./useAutomationButtons";
import { recordShakes } from "../shakes.testSupport";

const focus = vi.hoisted(() => ({ focused: false }));
vi.mock("../windowFocus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../windowFocus")>()),
  windowFocused: () => focus.focused,
}));

const invoice: CollectionRecord = {
  id: "rec-12",
  path: "Invoices/12.md",
  conflicted: false,
  values: [
    { field: "title", value: "Invoice 12", validation: { status: "valid" }, resolvedRelations: [] },
  ],
};

type Button = { field: string; state: AutomationButtonState };

function stub(
  answer:
    | { record: null }
    | { record: CollectionRecord; collectionPath: string; buttons: Button[] },
) {
  const activity = new Set<(event: WorkspaceActivityEvent) => void>();
  const settled = new Set<(event: AutomationRunSettledEvent) => void>();
  const changed = new Set<(event: { workspaceId: string }) => void>();
  const listed = (buttons: Button[]): ListAutomationButtonsResult => ({
    buttons: buttons.map((button) => ({ ...button, table: null })),
  });
  const bridge = {
    listRecordButtons: vi.fn(async (): Promise<ListRecordButtonsResult> =>
      answer.record === null
        ? answer
        : {
            record: answer.record,
            collectionPath: answer.collectionPath,
            fields: answer.buttons.map((button) => button.field),
          },
    ),
    listAutomationButtons: vi.fn(async () => listed(answer.record === null ? [] : answer.buttons)),
    pressAutomationButton: vi.fn(async (): Promise<PressAutomationButtonResult> => ({
      busy: false,
      claimId: "atc_press",
      settled: null,
    })),
    onWorkspaceActivity: vi.fn((listener: (event: WorkspaceActivityEvent) => void) => {
      activity.add(listener);
      return () => activity.delete(listener);
    }),
    onAutomationRunSettled: vi.fn((listener: (event: AutomationRunSettledEvent) => void) => {
      settled.add(listener);
      return () => settled.delete(listener);
    }),
    onAutomationRunWaiting: vi.fn(() => () => undefined),
    onCollectionAutomationsChanged: vi.fn((listener: (event: { workspaceId: string }) => void) => {
      changed.add(listener);
      return () => changed.delete(listener);
    }),
    emitChanged: (event: { workspaceId: string }) => {
      for (const listener of [...changed]) listener(event);
    },
    emitActivity: (event: WorkspaceActivityEvent) => {
      for (const listener of [...activity]) listener(event);
    },
    emitSettled: (event: AutomationRunSettledEvent) => {
      for (const listener of [...settled]) listener(event);
    },
    listed,
  };
  vi.stubGlobal("dohcDesktop", bridge);
  return bridge;
}

afterEach(() => {
  cleanup();
  resetAutomationButtonsForTests();
  resetListAccountForTests();
  vi.unstubAllGlobals();
  focus.focused = false;
});

describe("RecordButtonsRow", () => {
  it("asks before it runs an action dohc cannot undo, and runs it only on Run", async () => {
    const bridge = stub({
      record: invoice,
      collectionPath: "Invoices",
      buttons: [
        {
          field: "Mark paid",
          state: {
            kind: "ready",
            automationId: "collection:Invoices#paid",
            irreversible: [
              { name: "invoices.settle", label: "Settle" },
              { name: "receipts.send", label: "Send receipt" },
            ],
          },
        },
      ],
    });
    render(
      <RecordButtonsRow
        workspaceId="ws-1"
        path="Invoices/12.md"
        onError={() => undefined}
        onNotice={() => undefined}
        onOpenHistory={() => undefined}
      />,
    );
    const button = await screen.findByRole("button", { name: "Mark paid for Invoice 12" });
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBeNull());
    fireEvent.click(button);
    const question = screen.getByRole("dialog", { name: "Run Mark paid for Invoice 12" });
    expect(question.textContent).toContain("The actions Settle and Send receipt cannot be undone.");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement?.textContent).toBe("Run");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(bridge.pressAutomationButton).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(screen.getByRole("dialog").getAttribute("aria-describedby")).toBe(
      screen.getByText("The actions Settle and Send receipt cannot be undone.").id,
    );
    const run = screen.getByRole("button", { name: "Run" });
    fireEvent.keyDown(run, { key: "Tab" });
    expect(document.activeElement?.textContent).toBe("Cancel");
    fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(run);
    const held = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    run.dispatchEvent(held);
    expect(held.defaultPrevented).toBe(true);
    expect(bridge.pressAutomationButton).not.toHaveBeenCalled();
    fireEvent.click(run);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(button);
    await waitFor(() => expect(bridge.pressAutomationButton).toHaveBeenCalledTimes(1));
    expect(bridge.pressAutomationButton).toHaveBeenCalledWith(
      expect.objectContaining({ confirmed: ["invoices.settle", "receipts.send"] }),
    );
  });
});

const UNCHECKED = "dohc cannot check this button now. Try again when its host is available.";
const DENIED = "This button cannot use the requested Collection or operations.";
const READY: AutomationButtonState = { kind: "ready", automationId: "collection:Invoices#paid" };
const row = (onError = vi.fn(), onNotice = vi.fn()) => (
  <RecordButtonsRow
    workspaceId="ws-1"
    path="Invoices/12.md"
    onError={onError}
    onNotice={onNotice}
    onOpenHistory={() => undefined}
  />
);
const checkAgain = () =>
  screen.queryByRole("button", { name: "Check Mark paid for Invoice 12 again" });

describe("RecordButtonsRow in an Edit share view", () => {
  it.each<[string, AutomationButtonState, string | null, boolean]>([
    ["cannot run", { kind: "disabled", reason: DENIED }, null, true],
    ["could not be checked", { kind: "unchecked", reason: UNCHECKED }, null, false],
    ["is refused", READY, "You cannot run this.", true],
    ["finds no answer", READY, "DaemonRefusalError [WORKSPACE_UNAVAILABLE]: Not now.", false],
  ])("shakes a button pressed when it %s", async (_, state, failure, shakes) => {
    const bridge = stub({
      record: invoice,
      collectionPath: "Invoices",
      buttons: [{ field: "Mark paid", state }],
    });
    if (failure) bridge.pressAutomationButton.mockRejectedValueOnce(new Error(failure));
    const onError = vi.fn();
    render(row(onError));
    const button = await screen.findByRole("button", { name: "Mark paid for Invoice 12" });
    await waitFor(() =>
      failure
        ? expect(button.getAttribute("aria-disabled")).toBeNull()
        : expect(button.getAttribute("aria-describedby")).not.toBeNull(),
    );
    const shaken = recordShakes();
    fireEvent.click(button);
    if (failure) await waitFor(() => expect(onError).toHaveBeenCalled());
    await act(async () => {});
    expect(shaken).toEqual(shakes ? [button] : []);
    if (!failure || shakes) return;
    // Trying again gets a no.
    bridge.pressAutomationButton.mockRejectedValueOnce(new Error("You cannot run this."));
    await act(async () => onError.mock.calls[0]![2]());
    expect(shaken).toEqual([button]);
  });

  it("keeps the newest answer when an older read lands late, and reads nothing for a closed workspace", async () => {
    const bridge = stub({
      record: invoice,
      collectionPath: "Invoices",
      buttons: [{ field: "Mark paid", state: { kind: "unchecked", reason: UNCHECKED } }],
    });
    const onError = vi.fn();
    render(row(onError));
    const button = await screen.findByRole("button", { name: "Mark paid for Invoice 12" });
    await waitFor(() => expect(checkAgain()).not.toBeNull());
    const older = deferred<ListAutomationButtonsResult>(),
      newer = deferred<ListAutomationButtonsResult>();
    bridge.listAutomationButtons
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    fireEvent.click(checkAgain()!);
    act(() => bridge.emitChanged({ workspaceId: "ws-1" }));
    expect(bridge.listAutomationButtons).toHaveBeenCalledTimes(3);
    await act(async () => newer.resolve(bridge.listed([{ field: "Mark paid", state: READY }])));
    expect(button.getAttribute("aria-disabled")).toBeNull();
    await act(async () =>
      older.resolve(
        bridge.listed([{ field: "Mark paid", state: { kind: "unchecked", reason: UNCHECKED } }]),
      ),
    );
    expect(button.getAttribute("aria-disabled")).toBeNull();
    expect(button.getAttribute("aria-describedby")).toBeNull();
    expect(checkAgain()).toBeNull();
    const late = deferred<ListAutomationButtonsResult>();
    bridge.listAutomationButtons.mockReturnValueOnce(late.promise);
    act(() => bridge.emitChanged({ workspaceId: "ws-1" }));
    expect(bridge.listAutomationButtons).toHaveBeenCalledTimes(4);
    const store = automationButtonsFor("ws-1", { collectionPath: "Invoices" });
    act(() => disposeAutomationButtons("ws-1"));
    await act(async () =>
      late.resolve(
        bridge.listed([{ field: "Mark paid", state: { kind: "disabled", reason: DENIED } }]),
      ),
    );
    expect(store.states()?.get("Mark paid")).toEqual(READY);
    await store.refresh();
    expect(bridge.listAutomationButtons).toHaveBeenCalledTimes(4);
    expect(onError).not.toHaveBeenCalled();
  });
});

describe("a list's buttons, when another account signs in", () => {
  let answers = 0;
  const signIn = (account: string) =>
    act(async () =>
      hearListAccount(
        { account, expired: false, relay: null, changes: ++answers, answer: answers },
        true,
      ),
    );
  const of = { datasetId: "trips", table: "people" };
  const record = { id: "1", label: "Secret town" };

  it("goes with every run and Try again of the account that left", async () => {
    const bridge = stub({ record: null });
    const onError = vi.fn(),
      onNotice = vi.fn();
    await signIn("A");
    const mine = renderHook(() =>
      useAutomationButtons({ workspaceId: "ws-1", of, onError, onNotice }),
    ).result.current!;
    bridge.pressAutomationButton.mockRejectedValueOnce(new Error("no connection"));
    await act(() => mine.press("Mark paid", record));
    expect(onError).toHaveBeenCalledOnce();
    const again = onError.mock.calls[0]![2] as () => void;
    // Another press is still out.
    const slow = deferred<PressAutomationButtonResult>();
    bridge.pressAutomationButton.mockReturnValueOnce(slow.promise);
    const pressed = mine.press("Send", record);

    await signIn("B");
    const theirs = automationButtonsFor("ws-1", of);
    expect(theirs).not.toBe(mine);
    expect(theirs.view("Send", record.id).running).toBe(false);
    await act(async () => {
      slow.reject(new Error("no connection"));
      await pressed;
    });
    act(again);
    await signIn("A");
    act(again);
    await act(async () => {});
    expect(onError).toHaveBeenCalledOnce();
    expect(onNotice).not.toHaveBeenCalled();
    expect(bridge.pressAutomationButton).toHaveBeenCalledTimes(2);
  });

  it("leaves those of a Collection kept as files alone", async () => {
    stub({ record: null });
    await signIn("A");
    const files = automationButtonsFor("ws-1", { collectionPath: "Invoices" });
    await signIn("B");
    expect(automationButtonsFor("ws-1", { collectionPath: "Invoices" })).toBe(files);
  });
});
