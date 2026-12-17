// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Fragment, type ReactNode } from "react";
import type { EngineMomentRecord } from "../../ipc/bridgeContract";
import { EngineHistoryView } from "./EngineHistory";

// This suite checks protected metadata, not viewport measurement. The real
// virtualizer is covered by history-virtualization.spec.ts in Chromium.
vi.mock("@legendapp/list/react", () => ({
  LegendList: ({
    data,
    renderItem,
    ListHeaderComponent,
  }: {
    data: unknown[];
    renderItem: (props: { item: unknown; index: number }) => ReactNode;
    ListHeaderComponent: ReactNode;
  }) => (
    <>
      {ListHeaderComponent}
      {data.map((item, index) => (
        <Fragment key={index}>{renderItem({ item, index })}</Fragment>
      ))}
    </>
  ),
}));

const moment = (overrides: Partial<EngineMomentRecord> & { id: string }): EngineMomentRecord => ({
  versionId: "main",
  path: "notes/plan.md",
  recordedAtMs: 100,
  operation: "write",
  origin: "local-file",
  momentOrder: 0,
  ...overrides,
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("EngineHistoryView protected rows", () => {
  it("renders a lock on protected moments and none on ordinary ones", () => {
    render(
      <EngineHistoryView
        entries={[
          moment({
            id: "m-secret",
            path: ".env",
            protected: true,
            summary: "Updated .env",
            momentOrder: 2,
          }),
          moment({ id: "m-plain", momentOrder: 1 }),
        ].map((entry) => ({ kind: "file" as const, moment: entry }))}
        hasMore={false}
        loadingMore={false}
        onLoadMore={() => {}}
        onOpenMoment={() => {}}
      />,
    );
    expect(screen.getAllByTestId("engine-moment-lock")).toHaveLength(1);
    expect(
      screen
        .getAllByTestId("engine-moment-summary")
        .find((summary) => summary.textContent === "Updated .env"),
    ).toBeTruthy();
    const rows = screen.getAllByTestId("engine-moment-open");
    expect(rows).toHaveLength(2);
    expect(screen.queryByText("Some protected activity in this range is not shown.")).toBeNull();
  });
});
