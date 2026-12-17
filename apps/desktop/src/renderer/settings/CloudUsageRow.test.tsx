// @vitest-environment jsdom
import { act, cleanup, fireEvent, render as renderRow, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudAccountUsageResult } from "../../ipc/bridgeContract";
import { CloudAccountUsage } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CloudUsageRow, PLAN_LIMIT_REACHED, formatStorage } from "./CloudUsageRow";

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
  it("summarizes usage calmly, without a plan link when the server names none", async () => {
    bridgeMock.readServerAccountUsage.mockResolvedValue(available());
    render(<CloudUsageRow sessionKey="relay|sam" />);
    expect(await screen.findByTestId("cloud-usage-summary")).toHaveProperty(
      "textContent",
      "1.2 GB of 5 GB · 2 of 3 homes · 1 of 3 published apps",
    );
    expect(screen.queryByTestId("cloud-usage-limit")).toBeNull();
    expect(screen.queryByTestId("cloud-manage-plan")).toBeNull();
  });

  it("says plainly what a full plan means and opens the server's plan page", async () => {
    bridgeMock.readServerAccountUsage.mockResolvedValue(
      available({
        planName: "Studio",
        storageBytes: 5 * GB,
        billingUrl: "https://billing.example.test/manage",
      }),
    );
    render(<CloudUsageRow sessionKey="relay|sam" />);
    expect((await screen.findByTestId("cloud-usage-limit")).textContent).toBe(PLAN_LIMIT_REACHED);
    expect(PLAN_LIMIT_REACHED).not.toMatch(/delete/i);
    expect(screen.getByText("Studio plan")).toBeTruthy();
    fireEvent.click(screen.getByTestId("cloud-manage-plan"));
    expect(bridgeMock.openExternalUrl).toHaveBeenCalledWith({
      url: "https://billing.example.test/manage",
    });
  });

  it("names usage without a limit when the plan sets none", async () => {
    bridgeMock.readServerAccountUsage.mockResolvedValue(
      available({
        storageBytes: 512,
        storageLimitBytes: null,
        workspaces: 1,
        workspaceLimit: null,
        publications: 0,
        publicationLimit: null,
      }),
    );
    render(<CloudUsageRow sessionKey="relay|sam" />);
    expect((await screen.findByTestId("cloud-usage-summary")).textContent).toBe(
      "512 bytes stored · 1 home · 0 published apps",
    );
  });

  it("shows nothing when signed out, unavailable, or failing", async () => {
    for (const answerWith of [
      async (): Promise<CloudAccountUsageResult> => ({ status: "signed-out" }),
      async (): Promise<CloudAccountUsageResult> => ({ status: "unavailable" }),
      async (): Promise<CloudAccountUsageResult> => {
        throw new Error("offline");
      },
    ]) {
      const answer = answerWith();
      bridgeMock.readServerAccountUsage.mockReturnValueOnce(answer);
      const { container, unmount } = render(<CloudUsageRow sessionKey="relay|sam" />);
      await act(async () => {
        await answer.catch(() => undefined);
      });
      expect(container.innerHTML).toBe("");
      unmount();
    }
  });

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

it("formats storage in the unit a person reads", () => {
  expect(formatStorage(1)).toBe("1 byte");
  expect(formatStorage(2048)).toBe("2 KB");
  expect(formatStorage(Math.round(1.25 * 1024 ** 2))).toBe("1.2 MB");
  expect(formatStorage(5 * GB)).toBe("5 GB");
  expect(formatStorage(15.7 * GB)).toBe("15 GB");
});
