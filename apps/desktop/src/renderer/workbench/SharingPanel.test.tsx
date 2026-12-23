// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { SharingPanel, type SharingActions, type SharingLaneView } from "./SharingView";

const automationShareImpact = vi.fn();
vi.mock("../bridge", () => ({ bridge: () => ({ automationShareImpact }) }));
afterEach(cleanup);

const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const setup = { reason: "unexplained", openSyncSettings: vi.fn(), connect: vi.fn() } as const;
const lane = (kind: "granted" | "received", rows: unknown[]) =>
  ({
    status: "ready",
    answer: {
      ref: null,
      rows,
      visibility: "visible",
      coverage: { kind, complete: true, observation: "interval" },
      unknownReason: null,
      checkedAtMs: 1,
      freshness: "fresh",
      nextCursor: null,
    },
  }) as unknown as SharingLaneView;

it("checks the lists that came with a canvas before raising someone to Edit", async () => {
  automationShareImpact.mockResolvedValue({
    stops: [
      {
        automationId: "collection:Tasks#tidy",
        automationName: "Tidy",
        collectionPath: "Tasks",
        target: "Budget",
        action: "change",
      },
    ],
  });
  const actions = { retune: vi.fn(), startEnd: vi.fn() };
  const row = {
    kind: "share",
    shareId: "share-ana",
    grantId: "ana",
    via: "named",
    granterUserId: "owner",
    granterEmail: null,
    recipientUserId: "user-ana",
    recipientEmail: "ana@dohc.test",
    subjectName: "Print fair",
    sharerName: null,
    selector: { paths: [CANVAS], versionId: null, collections: ["Contacts", "Tasks"] },
    endedCollections: ["Contacts"],
    access: "view",
    status: "active",
    generation: 1,
  };
  const user = userEvent.setup();
  render(
    <SharingPanel
      workspaceId="ws-1"
      granted={lane("granted", [row])}
      received={lane("received", [])}
      grantedSetup={setup}
      receivedSetup={setup}
      conflictCount={null}
      waiting={new Map()}
      notSentWhileOpen={[]}
      mounts={[]}
      skipView={new Map()}
      removedEndedCopies={new Map()}
      invitations={false}
      accessChanges={{}}
      confirmKey={null}
      busyShareIds={new Set()}
      actions={actions as unknown as SharingActions}
    />,
  );
  await user.click(screen.getByTestId("sharing-item-toggle"));
  await user.click(screen.getByRole("button", { name: /: Can view$/ }));
  await user.click(await screen.findByTestId("sharing-person-access-ana-edit"));
  await waitFor(() => expect(actions.startEnd).toHaveBeenCalledOnce());
  expect(automationShareImpact).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "ws-1",
    recipientEmail: "ana@dohc.test",
    paths: [CANVAS],
    access: "edit",
    collections: ["Tasks"],
  });
  expect(actions.retune).not.toHaveBeenCalled();
});
