import { afterEach, expect, it, vi } from "vitest";
import { createLiveMarkdownJournalValidator } from "@dohc/ydoc-projection/live-journal-validation";
import {
  cleanupLiveDeliveryFixtures,
  hash,
  policy,
  registered,
} from "../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport";
import { captureNamedLiveFrameHost, createNamedFrameChanges } from "./namedLiveFrameHost";
import { createLiveTickets } from "./liveTickets";
import { liveBrowserActor } from "./liveBrowserContext";
import type { CapacityLiveAdmissionValidator } from "./ownerOutboxDelivery";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  cleanupLiveDeliveryFixtures();
  vi.restoreAllMocks();
});
function deferred() {
  let resolve!: () => void;
  return {
    promise: new Promise<void>((done) => {
      resolve = done;
    }),
    resolve: () => resolve(),
  };
}
const validateProjection = createLiveMarkdownJournalValidator(policy);
const validateJournal: CapacityLiveAdmissionValidator = ({
  retainStateUpdate: _retainStateUpdate,
  ...input
}) => validateProjection(input);
async function fixture(validate: CapacityLiveAdmissionValidator) {
  const relay = registered({
    deployment: true,
    liveTickets: {
      retainedTicketsPerPrincipalGrant: 2,
      expiredTicketCleanupBatchSize: 1,
      now: () => 1_000,
    },
  });
  cleanup.push(() => relay.close());
  const update = relay.update("editor", "Pending editor edit"),
    captured = relay.capture(update, "named-delivery");
  const { binding } = captured.metadata,
    document = captured.cutToken.document,
    coordinate = captured.host;
  const scope = {
    kind: "named" as const,
    workspaceId: document.workspaceId,
    shareId: "share",
    grantId: "grant",
    userId: "reader",
  };
  const tickets = createLiveTickets({
    storage: relay.storage,
    audience: "https://share.example.test",
    key: new Uint8Array(32).fill(13),
    hostReports: { currentBinding: async () => ({ connection: coordinate, binding }) },
  });
  const minted = await tickets.mint({ objectId: document.objectId }, scope);
  const ticket = await tickets.redeem(minted!.token, scope);
  const commit = vi.spyOn(relay.storage, "commitLiveUpdateJournal");
  const capture = captureNamedLiveFrameHost({
    ticket: ticket!,
    actor: liveBrowserActor(scope),
    storage: relay.storage,
    validate,
    native: {
      client: {
        async readLiveApplicationAck() {
          const result = commit.mock.results.at(-1)?.value?.result;
          if (result?.kind !== "accepted") throw new Error("Missing admission");
          return {
            ...result.receipt,
            localYDocSequence: result.receipt.journalCursor,
            applicationReplayed: result.replayed,
          };
        },
      } as never,
      workspace: "handle",
      registrationId: 1,
      coordinate,
      binding,
      invalidated: new AbortController().signal,
      changes: createNamedFrameChanges(1),
      deadlineMs: 5_000,
      nextRequestId: () => 1,
      drain: async () => {},
    },
    bounds: {
      maxClientVectorBytes: 1_000,
      maxSyncOutputBytes: 10_000,
      maxAppliedUpdateBytes: 10_000,
      maxSubmissionBytes: 10_000,
      maxAdmissionBytes: 100_000,
    },
  });
  cleanup.push(() => capture.close());
  const input = { deliveryId: "named-delivery", updateDigest: hash(update), updateBytes: update };
  return { relay, capture, input, commit };
}
it("recaptures and revalidates an advanced cut while admitting the same delivery exactly once", async () => {
  const entered = deferred(),
    release = deferred();
  const validate = vi.fn<CapacityLiveAdmissionValidator>(async (input) => {
    if (validate.mock.calls.length === 1) {
      entered.resolve();
      await release.promise;
    }
    return validateJournal(input);
  });
  const f = await fixture(validate),
    submitted = f.capture.submit(f.input, new AbortController().signal);
  await entered.promise;
  const other = f.relay.storage.commitLiveUpdateJournal(
    f.relay.capture(Uint8Array.of(0, 0), "other-delivery"),
  );
  expect(other.result.kind).toBe("accepted");
  release.resolve();
  expect(await submitted).toMatchObject({ result: "success" });
  expect(validate.mock.calls.map(([input]) => input.suffix.length)).toEqual([0, 1]);
  expect(f.commit.mock.results.map((row) => row.value.result.kind)).toEqual([
    "accepted",
    "retry",
    "accepted",
  ]);
  expect(f.relay.journalRows().journal).toMatchObject([
    { delivery_id: "other-delivery" },
    { delivery_id: f.input.deliveryId },
  ]);
  await f.capture.submit(f.input, new AbortController().signal);
  expect(f.relay.journalRows().journal).toHaveLength(2);
});
