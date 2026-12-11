// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useAutomationsPanelState } from "./useAutomationsPanelState";

const ASK = { automationId: "collection:c#close-paid", run: null, name: "Close paid", seq: 1 };

describe("useAutomationsPanelState", () => {
  it("while About covers the panel, the toggle shows it again rather than closing it", () => {
    const onOpenRightPanel = vi.fn();
    const reload = vi.fn();
    const { result } = renderHook(() =>
      useAutomationsPanelState({
        reload,
        asksToClose: true,
        suppressRightPanel: true,
        onOpenRightPanel,
      }),
    );
    act(() => result.current.toggle.onToggle());
    expect(result.current.toggle.open).toBe(true);
    expect(reload).toHaveBeenCalledOnce();
    act(() => result.current.toggle.onToggle());
    expect(result.current.toggle.open).toBe(true);
    expect(result.current.panel.closeAsk).toBe(0);
    expect(onOpenRightPanel).toHaveBeenCalledTimes(2);
  });

  it("runs what waits on a close once the panel closes, and never when a draft keeps it", () => {
    const { result } = renderHook(() =>
      useAutomationsPanelState({ reload: vi.fn(), asksToClose: true }),
    );
    const then = vi.fn();
    act(() => result.current.toggle.close(then));
    expect(then).toHaveBeenCalledOnce();
    act(() => result.current.focus(ASK));
    act(() => result.current.toggle.close(then));
    expect(result.current.panel.closeAsk).toBe(1);
    act(() => result.current.panel.onStayed());
    expect(result.current.toggle.open).toBe(true);
    act(() => result.current.toggle.close(then));
    act(() => result.current.panel.onClose());
    expect(then).toHaveBeenCalledTimes(2);
    expect(result.current.toggle.open).toBe(false);
    expect(result.current.panel.focus).toBeNull();
  });

  it("keeps an ask only once the page shows the panel", () => {
    let show: (() => void) | null = null;
    const { result } = renderHook(() =>
      useAutomationsPanelState({
        reload: vi.fn(),
        asksToClose: true,
        beforeShow: (then) => {
          show = then;
        },
      }),
    );
    act(() => result.current.focus(ASK));
    expect(result.current.toggle.open).toBe(false);
    expect(result.current.panel.focus).toBeNull();
    act(() => show?.());
    expect(result.current.toggle.open).toBe(true);
    expect(result.current.panel.focus).toEqual(ASK);
  });
});
