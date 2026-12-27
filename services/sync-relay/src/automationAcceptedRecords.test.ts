import { expect, it, vi } from "vitest";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import type { AutomationReplica } from "./automationReplicas";
import type { LiveUpdateJournalCutResult } from "./storage/types";
import { createAutomationAcceptedRecords } from "./automationAcceptedRecords";

const binding: LiveObjectBinding = {
  workspaceId: "work",
  mainVersionId: "main",
  objectId: "record",
  lineageClaimId: "a".repeat(64),
  currentPath: "Tasks/one.md",
  selectorPaths: ["Tasks"],
  restoreFenceGeneration: 0,
};

it.each([
  { change: "path", currentPath: "Tasks/moved.md", restoreFenceGeneration: 0 },
  { change: "restore fence", currentPath: binding.currentPath, restoreFenceGeneration: 1 },
])(
  "refuses to advance a record whose $change changed",
  async ({ currentPath, restoreFenceGeneration }) => {
    const apply = vi.fn();
    const onError = vi.fn();
    const replica = {
      workspaceId: "work",
      ownerUserId: "owner",
      workspace: "handle",
      signal: new AbortController().signal,
      nextRequestId: () => 1,
      client: {
        ownerYDocListDrafts: async () => ({ drafts: [{ binding, acceptedCursor: 1 }], next: null }),
        ownerYDocReadState: async () => ({ acceptedCursor: 1, revision: 1, nativeHeadSequence: 1 }),
        ownerYDocApplyAcceptedFrame: apply,
      } as unknown as AutomationReplica["client"],
      withRecordWork: <T>(work: () => Promise<T>) => work(),
    };
    const tracker = createAutomationAcceptedRecords({
      replica,
      namespace: "relay",
      synchronize: vi.fn(),
      onError,
      storage: {
        automationRecordBinding: () => null,
        automationRecordJournalCursor: (target) => (target.objectId === binding.objectId ? 2 : 0),
        readLiveUpdateJournalCut: ({ document }) => {
          expect(document.objectId).toBe(binding.objectId);
          return {
            kind: "cut",
            cut: {
              currentPath,
              restoreFenceGeneration,
              checkpoint: { cursor: null },
              suffix: [{ cursor: 2, bytes: Uint8Array.of(0, 0) }],
            },
          } as unknown as LiveUpdateJournalCutResult;
        },
      },
    });
    await tracker.refreshChanged();
    expect(apply).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      binding.currentPath,
      new Error("Accepted record binding changed before refresh."),
    );
  },
);
