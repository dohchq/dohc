// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { bridge } from "../bridge";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { MarkdownChangeMarksReader } from "./useMarkdownChangeMarks";

vi.mock("../bridge", () => ({ bridge: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("allows five more retries after the page finishes updating", async () => {
  vi.useFakeTimers();
  const listEngineMoments = vi.fn().mockResolvedValue({ status: "updating" });
  vi.mocked(bridge).mockReturnValue({ listEngineMoments } as unknown as ReturnType<typeof bridge>);
  const page = (refreshKey: number) => (
    <WorkspaceSessionProvider workspaceId="home">
      <MarkdownChangeMarksReader
        workspaceId="home"
        path="note.md"
        engineObjectId="id"
        refreshKey={refreshKey}
        onUpdate={() => {}}
      />
    </WorkspaceSessionProvider>
  );
  const view = render(page(0));
  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  await advance(0);
  for (let i = 0; i < 6; i++) await advance(1000);
  expect(listEngineMoments).toHaveBeenCalledTimes(6);
  listEngineMoments.mockResolvedValueOnce({ moments: [] });
  view.rerender(page(1));
  await advance(0);
  view.rerender(page(2));
  await advance(0);
  expect(listEngineMoments).toHaveBeenCalledTimes(8);
  await advance(1000);
  expect(listEngineMoments).toHaveBeenCalledTimes(9);
});
