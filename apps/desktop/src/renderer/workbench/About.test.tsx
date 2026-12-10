// @vitest-environment jsdom
import { formatChatTime } from "../time";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessAnswer, AccessShareRow } from "@dohc/workspace-contracts/access";
import type { LinksInResult } from "@dohc/workspace-contracts/links";
import type {
  ChatFileMentionRecord,
  DohcDesktopBridge,
  ListEngineMomentsResponse,
} from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { AboutAccess, AboutLinks } from "./About";
import type { AccessFacts } from "./accessReason";

const bridgeMock = {
  getObjectAccess:
    vi.fn<
      (input: { workspaceId: string; ref: unknown; cursor?: string }) => Promise<AccessAnswer>
    >(),
  requestAccessRefresh:
    vi.fn<
      (input: {
        workspaceId: string;
        reason: string;
        wait?: true;
      }) => Promise<{ status: string } | undefined>
    >(),
  listEngineMoments:
    vi.fn<
      (input: {
        workspaceId: string;
        objectId?: string;
        limit?: number;
      }) => Promise<ListEngineMomentsResponse>
    >(),
  linksIn: vi.fn<DohcDesktopBridge["linksIn"]>(),
  chatFileMentionsPage: vi.fn<DohcDesktopBridge["chatFileMentionsPage"]>(),
  workspaceMembers: vi.fn<DohcDesktopBridge["workspaceMembers"]>(),
};

const notices = { report: vi.fn(), clear: vi.fn() };
const openSyncSettings = vi.fn();
const connect = vi.fn();
const SYNCED: AccessFacts = {
  cloud: { connected: true, workspaceSynced: true, workspaceSyncConnected: true },
  shareView: false,
};
beforeEach(() => {
  for (const mock of [
    ...Object.values(bridgeMock),
    notices.report,
    notices.clear,
    openSyncSettings,
    connect,
  ])
    mock.mockReset();
  bridgeMock.requestAccessRefresh.mockResolvedValue(undefined);
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const CHECKED_AT = Date.UTC(2026, 9, 9, 9, 30);

function answer(overrides: Partial<AccessAnswer> = {}): AccessAnswer {
  return {
    ref: { kind: "path", path: "docs/plan.md", versionId: null },
    rows: [],
    visibility: "visible",
    unknownReason: null,
    coverage: { kind: "granted", complete: true, observation: "interval" },
    checkedAtMs: CHECKED_AT,
    freshness: "fresh",
    nextCursor: null,
    ...overrides,
  };
}

const UNKNOWN = answer({
  unknownReason: "not-listed-yet",
  coverage: { kind: "unavailable", complete: false, observation: "interval" },
  checkedAtMs: null,
  freshness: "unknown",
});

function share(overrides: Partial<AccessShareRow> = {}): AccessShareRow {
  return {
    kind: "share",
    shareId: "share-1",
    grantId: "grant-1",
    via: "named",
    granterUserId: "owner",
    granterEmail: "owner@example.com",
    recipientUserId: "sam",
    recipientEmail: "sam@example.com",
    subjectName: null,
    sharerName: null,
    selector: { paths: ["docs"], versionId: null },
    access: "edit",
    status: "active",
    generation: 1,
    ...overrides,
  };
}

const contexts = new Map<
  AccessFacts,
  { facts: AccessFacts; openSyncSettings: () => void; connect: () => void }
>();
function contextFor(facts: AccessFacts) {
  let context = contexts.get(facts);
  if (!context) {
    context = { facts, openSyncSettings, connect };
    contexts.set(facts, context);
  }
  return context;
}

function Access(props: {
  workspaceId?: string;
  path?: string;
  versionId?: string | null;
  versionPending?: boolean;
  open?: boolean;
  facts?: AccessFacts;
  sharing?: boolean;
  openSharing?: (target: { lane: "granted" | "received"; shareId: string | null }) => void;
  membershipLevel?: "view" | "comment" | "edit";
  membershipEnded?: boolean;
  ownName?: string;
  otherAccount?: { email: string | null };
  reconnects?: number;
}) {
  const [open, setOpen] = useState(props.open ?? true);
  return (
    <AboutAccess
      workspaceId={props.workspaceId ?? "workspace-a"}
      subject={{
        kind: "path",
        path: props.path ?? "docs/plan.md",
        versionId: props.versionId ?? null,
      }}
      versionPending={props.versionPending}
      expanded={open}
      onToggle={() => setOpen((current) => !current)}
      notices={notices}
      context={{
        ...contextFor(props.facts ?? SYNCED),
        sharing: props.sharing ?? false,
        ...(props.openSharing ? { openSharing: props.openSharing } : {}),
        ...(props.membershipLevel ? { membershipLevel: props.membershipLevel } : {}),
        ...(props.membershipEnded ? { membershipEnded: true } : {}),
        ...(props.otherAccount ? { otherAccount: props.otherAccount } : {}),
        ...(props.ownName ? { ownName: props.ownName } : {}),
        ...(props.reconnects === undefined ? {} : { reconnects: props.reconnects }),
      }}
    />
  );
}

describe("About Access", () => {
  it("lists each grant with its person or link and its level, and counts only active grants", async () => {
    bridgeMock.getObjectAccess.mockResolvedValue(
      answer({
        rows: [
          share({
            via: "link",
            grantId: "grant-link",
            recipientEmail: null,
            recipientUserId: null,
            access: "view",
          }),
          share(),
          share({
            grantId: "grant-old",
            recipientEmail: "kim@example.com",
            status: "revoked",
            access: null,
          }),
          share({
            grantId: "grant-gone",
            recipientEmail: "lee@example.com",
            status: "removed",
            access: null,
          }),
        ],
      }),
    );
    render(<Access />);
    const result = await screen.findByTestId("about-access-answer");
    expect(result.dataset.freshness).toBe("fresh");
    expect(result.dataset.coverage).toBe("granted");
    expect(screen.queryByTestId("about-access-freshness")).toBeNull();
    expect(screen.getByTitle(`Checked ${formatChatTime(CHECKED_AT).label}`)).toBeTruthy();
    const rows = screen.getAllByTestId("about-access-row");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Anyone with the linkCan view",
      "Ssam@example.comCan edit",
      "Kkim@example.comEnded",
      "Llee@example.comEnded",
    ]);
    expect(within(rows[0]!).getByText("Can view")).toBeTruthy();
    expect(within(rows[1]!).getByText("Can edit")).toBeTruthy();
    expect(within(rows[1]!).getByText("Can edit").classList.contains("text-muted")).toBe(true);
    expect(within(rows[2]!).queryByRole("img")).toBeNull();
    expect(screen.getByTestId("about-access-count").textContent).toBe("2");
    expect(rows.map((row) => row.querySelector(".flex-1")!.classList.contains("text-ink"))).toEqual(
      [true, true, false, false],
    );
  });

  it("tells a cause it cannot name apart from no access, and checks again on Try again", async () => {
    bridgeMock.getObjectAccess.mockResolvedValueOnce(UNKNOWN).mockResolvedValue(answer());
    render(<Access />);
    const unknown = await screen.findByTestId("about-access-unknown");
    expect(unknown.dataset.reason).toBe("unexplained");
    expect(unknown.textContent).toContain(
      "dohc could not check access for this file. Someone may still have access.",
    );
    expect(screen.getByTestId("about-access-freshness").textContent).toBe("Unknown");
    expect(screen.queryByTestId("about-access-empty")).toBeNull();
    expect(screen.queryByTestId("about-access-count")).toBeNull();

    await userEvent.setup().click(within(unknown).getByText("Try again"));
    await screen.findByTestId("about-access-empty");
    expect(bridgeMock.requestAccessRefresh).toHaveBeenCalledTimes(2);
  });

  it("never shows workspace A's answer after a switch to workspace B", async () => {
    const forA = deferred<AccessAnswer>();
    bridgeMock.getObjectAccess.mockImplementation(({ workspaceId }) =>
      workspaceId === "workspace-a"
        ? forA.promise
        : Promise.resolve(answer({ rows: [share({ recipientEmail: "b@example.com" })] })),
    );
    const { rerender } = render(<Access workspaceId="workspace-a" />);
    await waitFor(() => expect(bridgeMock.getObjectAccess).toHaveBeenCalledTimes(1));
    rerender(<Access workspaceId="workspace-b" />);
    expect((await screen.findByTestId("about-access-row")).textContent).toContain("b@example.com");

    await act(async () =>
      forA.resolve(answer({ rows: [share({ recipientEmail: "a@example.com" })] })),
    );
    expect(screen.getAllByTestId("about-access-row").map((row) => row.textContent)).toEqual([
      "Bb@example.comCan edit",
    ]);
  });
});

type LinksPage = NonNullable<LinksInResult>;
type LinkRecord = LinksPage["entries"][number];

function link(source: string, line: number, ordinal = 0): LinkRecord {
  const title = source.split("/").at(-1)!.replace(/\.md$/, "");
  const snippet = `${title} cites [[plan]] here.`;
  const start = snippet.indexOf("[[");
  return {
    source,
    title,
    ordinal,
    span: [start, start + 8],
    line,
    snippet,
    highlightStart: start,
    highlightEnd: start + 8,
  };
}

function linksPage(entries: LinkRecord[], overrides: Partial<LinksPage> = {}): LinksPage {
  return {
    versionId: "main",
    subject: { path: "docs/plan.md", objectId: "plan" },
    entries,
    unchecked: [],
    complete: true,
    indexBuilding: false,
    mountsCovered: true,
    nextCursor: null,
    ...overrides,
  };
}

// IntersectionObserver for rows that are in view: it reports once on
// observe, as the browser's first report does. What it returns scrolls every
// observed row out of view and back, so each reports again.
function observeAllInView() {
  const live = new Set<() => void>();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private report: (() => void) | null = null;
      private readonly callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        const report = () =>
          this.callback(
            [{ isIntersecting: true, target } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          );
        this.report = report;
        live.add(report);
        void Promise.resolve().then(() => {
          if (live.has(report)) report();
        });
      }
      disconnect() {
        if (this.report) live.delete(this.report);
      }
    },
  );
  return async () => {
    for (let pass = 0; pass < 3; pass += 1) {
      act(() => {
        for (const report of live) report();
      });
      await settleAll();
    }
  };
}

async function settleAll() {
  for (let round = 0; round < 6; round += 1) await act(async () => {});
}

const openLink = vi.fn<(path: string, line: number) => void>();
const openChat = vi.fn<(mention: ChatFileMentionRecord) => void>();

function Links(props: {
  workspaceId?: string;
  path?: string;
  revision?: number;
  open?: boolean;
  chats?: boolean;
}) {
  const [open, setOpen] = useState(props.open ?? true);
  return (
    <AboutLinks
      workspaceId={props.workspaceId ?? "workspace-a"}
      path={props.path ?? "docs/plan.md"}
      revision={props.revision ?? 0}
      expanded={open}
      onToggle={() => setOpen((current) => !current)}
      onOpenLink={openLink}
      {...(props.chats ? { onOpenChat: openChat } : {})}
      notices={notices}
    />
  );
}

const linkRows = () => screen.queryAllByTestId("about-link");

describe("About Links", () => {
  beforeEach(() => {
    openLink.mockReset();
    openChat.mockReset();
  });

  it("asks once for a page that keeps failing, files one Notices row, and asks again only on Try again", async () => {
    const scrollBack = observeAllInView();
    bridgeMock.linksIn
      .mockResolvedValueOnce(linksPage([link("notes/alpha.md", 2)], { nextCursor: "one" }))
      .mockRejectedValue(new Error("engine unavailable"));
    render(<Links />);
    await waitFor(() => expect(notices.report).toHaveBeenCalledOnce());
    await settleAll();
    await scrollBack();
    expect(bridgeMock.linksIn).toHaveBeenCalledTimes(2);
    expect(notices.report).toHaveBeenCalledOnce();
    expect(linkRows()).toHaveLength(1);
    expect(screen.getByTestId("about-links-more")).toBeTruthy();

    bridgeMock.linksIn
      .mockResolvedValueOnce(linksPage([link("notes/alpha.md", 2)], { nextCursor: "one" }))
      .mockResolvedValueOnce(linksPage([link("notes/beta.md", 5)]));
    const report = notices.report.mock.calls[0]![0] as { retry: () => void };
    await act(async () => report.retry());
    await waitFor(() => expect(linkRows()).toHaveLength(2));
    expect(bridgeMock.linksIn.mock.calls.map(([input]) => input.cursor)).toEqual([
      undefined,
      "one",
      undefined,
      "one",
    ]);
  });
});
