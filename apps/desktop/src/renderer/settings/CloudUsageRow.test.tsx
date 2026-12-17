// @vitest-environment jsdom
import { act, cleanup, render as renderRow, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudAccountUsageResult } from "../../ipc/bridgeContract";
import { CloudAccountUsage } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CloudUsageRow } from "./CloudUsageRow";

const bridgeMock = {
  readServerAccountUsage: vi.fn<(payload: object) => Promise<CloudAccountUsageResult>>(),
  openExternalUrl: vi.fn(async () => undefined),
};
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

const render = (row: ReactElement) =>
  renderRow(row, {
    wrapper: ({ children }) => (
      <WorkspaceSessionProvider workspaceId="ws-1">{children}</WorkspaceSessionProvider>
    ),
  });

const GB = 1024 ** 3;
const USAGE: CloudAccountUsage = {
  planName: null,
  storageBytes: Math.round(1.2 * GB),
  storageLimitBytes: 5 * GB,
  workspaces: 2,
  workspaceLimit: 3,
  publications: 1,
  publicationLimit: 3,
  billingUrl: null,
};
const available = (usage: Partial<CloudAccountUsage> = {}): CloudAccountUsageResult => ({
  status: "available",
  usage: { ...USAGE, ...usage },
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the account usage row", () => {
  it("drops the previous account's late answer after the session changes", async () => {
    const first = deferred<CloudAccountUsageResult>();
    const second = deferred<CloudAccountUsageResult>();
    bridgeMock.readServerAccountUsage
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { rerender } = render(<CloudUsageRow sessionKey="relay|sam" />);
    rerender(<CloudUsageRow sessionKey="relay|ana" />);
    await act(async () => {
      second.resolve(available({ workspaces: 1 }));
      await second.promise;
    });
    await act(async () => {
      first.resolve(available({ workspaces: 3 }));
      await first.promise;
    });
    expect(screen.getByTestId("cloud-usage-summary").textContent).toContain("1 of 3 homes");
  });

  it("shows a calm notice at home or app limits and rejects non-http billing URLs", async () => {
    expect(
      CloudAccountUsage.safeParse({ ...USAGE, billingUrl: "javascript:alert(1)" }).success,
    ).toBe(false);
    expect(
      CloudAccountUsage.safeParse({ ...USAGE, billingUrl: "https://billing.example.test/" })
        .success,
    ).toBe(true);
    bridgeMock.readServerAccountUsage.mockResolvedValueOnce(
      available({ workspaces: 3, workspaceLimit: 3 }),
    );
    render(<CloudUsageRow sessionKey="relay|sam" />);
    expect((await screen.findByTestId("cloud-usage-limit")).textContent).toContain("home limit");
  });
});
