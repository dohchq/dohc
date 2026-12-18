// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RetryCollectionAutomationResult } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { useAutomationRetry } from "./useAutomationRetry";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const request = (
  target: { automationId: string; claimId: string; onServer: boolean },
  startOver: boolean,
) => bridge().retryCollectionAutomation({ workspaceId: "ws-a", ...target, startOver });

function Retry(props: {
  workspaceId: string;
  onError: () => void;
  onQueued: () => void;
  onSwitchedOff?: () => void;
}) {
  const { retry, dialog } = useAutomationRetry({
    ...props,
    onSwitchedOff: props.onSwitchedOff ?? (() => undefined),
    request,
  });
  return (
    <>
      <button
        type="button"
        onClick={() =>
          retry({ automationId: "collection:Tasks#stamp", claimId: "atc_1", onServer: false })
        }
      >
        Try again
      </button>
      {dialog}
    </>
  );
}

describe("Try again for an automation run", () => {
  it("drops an answer that arrives after the workspace changed, instead of confirming or reporting it there", async () => {
    const answers: Array<{
      resolve: (value: RetryCollectionAutomationResult) => void;
      reject: (error: unknown) => void;
    }> = [];
    const retryCollectionAutomation = vi.fn(
      () =>
        new Promise<RetryCollectionAutomationResult>((resolve, reject) => {
          answers.push({ resolve, reject });
        }),
    );
    vi.stubGlobal("dohcDesktop", { retryCollectionAutomation });
    const onError = vi.fn();
    const onQueued = vi.fn();
    const { rerender } = render(<Retry workspaceId="ws-a" onError={onError} onQueued={onQueued} />);

    act(() => screen.getByRole("button", { name: "Try again" }).click());
    act(() => screen.getByRole("button", { name: "Try again" }).click());
    expect(retryCollectionAutomation).toHaveBeenCalledWith({
      workspaceId: "ws-a",
      automationId: "collection:Tasks#stamp",
      claimId: "atc_1",
      startOver: false,
      onServer: false,
    });
    rerender(<Retry workspaceId="ws-b" onError={onError} onQueued={onQueued} />);
    await act(async () => {
      answers[0]!.resolve({ status: "definition-changed", repeatsMessages: false });
      answers[1]!.reject(new Error("The workspace engine is not running."));
    });
    expect(screen.queryByTestId("automation-start-over")).toBeNull();
    expect(onError).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
  });
});
