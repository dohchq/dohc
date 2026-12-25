// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Fragment, type ReactNode } from "react";
import type { TimelineEntry } from "../../ipc/bridgeContract";
import { EngineHistoryView, type HistoryCollections } from "./EngineHistory";

// This suite checks what each row says and offers, not viewport measurement.
// The real virtualizer is covered by history-virtualization.spec.ts.
vi.mock("@legendapp/list/react", () => ({
  LegendList: ({
    data,
    renderItem,
    ListFooterComponent,
  }: {
    data: unknown[];
    renderItem: (props: { item: unknown; index: number }) => ReactNode;
    ListFooterComponent: ReactNode;
  }) => (
    <>
      {data.map((item, index) => (
        <Fragment key={index}>{renderItem({ item, index })}</Fragment>
      ))}
      {ListFooterComponent}
    </>
  ),
}));

afterEach(cleanup);

const BUDGET = "00000000-0000-4000-8000-000000000001";
const DAY = new Date(2026, 9, 16, 12).getTime();

function file(id: string): TimelineEntry {
  return {
    kind: "file",
    moment: {
      id,
      versionId: "main",
      path: "notes/plan.md",
      recordedAtMs: DAY,
      operation: "write",
      origin: "local-file",
      momentOrder: 1,
    },
  };
}

function view(props: Partial<Parameters<typeof EngineHistoryView>[0]> = {}) {
  const retry = vi.fn();
  const collections: HistoryCollections = new Map([[BUDGET, { name: "Budget" }]]);
  render(
    <EngineHistoryView
      entries={[]}
      hasMore={false}
      loadingMore={false}
      onLoadMore={() => {}}
      onOpenMoment={() => {}}
      collections={collections}
      onRetry={retry}
      {...props}
    />,
  );
  return { retry };
}

describe("History timeline sources", () => {
  it("names the Collections a partial page is missing, and Try again reads again", () => {
    const { retry } = view({
      entries: [file("m-1")],
      unavailableSources: [
        { datasetId: BUDGET },
        { datasetId: "00000000-0000-4000-8000-000000000009" },
      ],
    });
    expect(screen.getByTestId("history-sources-unavailable").textContent).toBe(
      "dohc could not load changes from Budget and 1 more.",
    );
    fireEvent.click(screen.getByTestId("history-sources-retry"));
    expect(retry).toHaveBeenCalledOnce();
    expect(screen.getByTestId("engine-moment-open")).toBeTruthy();
  });
});
