// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useAutomationHolds, type AutomationHoldNotice } from "./useAutomationHolds";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const hold = (workspace: string): AutomationHoldNotice => ({
  automationId: `collection:${workspace}#spend`,
  automationName: "Spend",
  definitionHash: "0123456789abcdef",
  step: "0",
  seq: 1,
  collection: workspace,
  collectionPath: workspace,
  target: "Budget",
  action: "change",
  stoppedFor: "bob@dohc.test",
  fileUnread: false,
  onServer: false,
});
const noServerHolds = async () => ({ holds: [] });

it("never lets an Allow that finishes after a workspace switch repaint the new workspace's holds", async () => {
  const confirmed = Promise.withResolvers<{ status: "confirmed" }>();
  const listAutomationHolds = vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
    holds: [hold(workspaceId)],
    stops: [],
    unprovenPaths: [],
  }));
  vi.stubGlobal("dohcDesktop", {
    listAutomationHolds,
    listServerAutomationHolds: noServerHolds,
    onAutomationHoldsChanged: () => () => undefined,
    confirmCollectionAutomationStep: () => confirmed.promise,
  });
  const reportShellError = vi.fn();
  const { result, rerender } = renderHook(
    ({ workspaceId }) => useAutomationHolds(workspaceId, true, reportShellError, ""),
    { initialProps: { workspaceId: "Trip" } },
  );
  await act(async () => undefined);
  expect(result.current.automationHolds).toEqual([hold("Trip")]);

  act(() => result.current.allowAutomationHold(hold("Trip")));
  rerender({ workspaceId: "Home" });
  await act(async () => undefined);
  expect(result.current.automationHolds).toEqual([hold("Home")]);

  await act(async () => {
    confirmed.resolve({ status: "confirmed" });
    await confirmed.promise;
  });
  expect(listAutomationHolds.mock.calls.map(([payload]) => payload.workspaceId)).toEqual([
    "Trip",
    "Home",
  ]);
  expect(result.current.automationHolds).toEqual([hold("Home")]);
});

it("dismisses the stopped steps by the verdicts it showed, then reads the notices again", async () => {
  const stop = { ...hold("Trip"), seq: 7 };
  const listAutomationHolds = vi.fn(async () => ({ holds: [], stops: [stop], unprovenPaths: [] }));
  const dismissAutomationStops = vi.fn(async () => undefined);
  vi.stubGlobal("dohcDesktop", {
    listAutomationHolds,
    listServerAutomationHolds: noServerHolds,
    onAutomationHoldsChanged: () => () => undefined,
    dismissAutomationStops,
  });
  const { result } = renderHook(() => useAutomationHolds("Trip", true, vi.fn(), ""));
  await act(async () => undefined);
  expect(result.current.automationStops).toEqual([stop]);
  await act(async () => {
    result.current.dismissAutomationStops([stop]);
  });
  expect(dismissAutomationStops).toHaveBeenCalledWith({
    workspaceId: "Trip",
    stops: [
      { automationId: stop.automationId, definitionHash: stop.definitionHash, step: "0", seq: 7 },
    ],
  });
  expect(listAutomationHolds).toHaveBeenCalledTimes(2);
});

it("lists the steps the server holds beside this computer's, reads them again when its notices change, and allows them there", async () => {
  const { onServer: _here, ...held } = hold("Trip");
  const listServerAutomationHolds = vi.fn(async () => ({ holds: [held] }));
  const confirmCollectionAutomationStep = vi.fn(async () => ({ status: "confirmed" as const }));
  vi.stubGlobal("dohcDesktop", {
    listAutomationHolds: async () => ({
      holds: [],
      stops: [],
      unreadable: false,
      unprovenPaths: [],
    }),
    listServerAutomationHolds,
    onAutomationHoldsChanged: () => () => undefined,
    confirmCollectionAutomationStep,
  });
  const reportShellError = vi.fn();
  const { result, rerender } = renderHook(
    ({ key }) => useAutomationHolds("Trip", true, reportShellError, key),
    { initialProps: { key: "" } },
  );
  await act(async () => undefined);
  expect(result.current.automationHolds).toEqual([{ ...held, onServer: true }]);
  rerender({ key: "automation-held:1" });
  await act(async () => undefined);
  expect(listServerAutomationHolds).toHaveBeenCalledTimes(2);
  await act(async () => {
    result.current.allowAutomationHold({ ...held, onServer: true });
  });
  expect(confirmCollectionAutomationStep).toHaveBeenCalledWith({
    workspaceId: "Trip",
    automationId: held.automationId,
    definitionHash: held.definitionHash,
    step: "0",
    seq: 1,
    onServer: true,
  });
  expect(listServerAutomationHolds).toHaveBeenCalledTimes(3);
  expect(reportShellError).not.toHaveBeenCalled();
});
