import {
  type DamagedTypingCheckpoint,
  readTypingCheckpoints,
  retireTypingCheckpoint,
} from "./outageTypingRecovery";
import type { CaptureRecoveryImportResult } from "@dohc/workspace-engine-client";

export type TypingCopyResult =
  | { outcome: "copied" | "discarded" | "missing" }
  | { outcome: "replayed" | "covered"; momentId: null }
  | { outcome: "imported"; momentId: string };

export async function actOnTypingCopy(input: {
  directory: string;
  workspaceId: string;
  checkpointId: string;
  action: "copy" | "discard";
  recovered?: () => CaptureRecoveryImportResult | undefined;
  assertCurrent: () => void;
  copyText: (text: string) => void;
}): Promise<TypingCopyResult> {
  const damaged: DamagedTypingCheckpoint[] = [];
  const unread: unknown[] = [];
  const row =
    (
      await readTypingCheckpoints(input.directory, input.workspaceId, {
        damaged: (each) => damaged.push(each),
        unread: (error) => unread.push(error),
      })
    ).find((each) => each.checkpoint.checkpointId === input.checkpointId) ??
    damaged.find((each) => each.checkpointId === input.checkpointId);
  input.assertCurrent();
  if (!row) {
    const recovery = input.recovered?.();
    if (!recovery) {
      // The copy may be in a file that could not be read, so it is not gone.
      if (unread.length > 0) throw unread[0];
      return { outcome: "missing" };
    }
    return recovery.outcome === "imported"
      ? { outcome: "imported", momentId: recovery.momentId! }
      : { outcome: recovery.outcome, momentId: null };
  }
  if (input.action === "copy") {
    const text = "checkpoint" in row ? row.checkpoint.text : row.text;
    if (text === null) throw new Error("This record has no text dohc can read.");
    input.copyText(text);
    return { outcome: "copied" };
  }
  await retireTypingCheckpoint(row);
  return { outcome: "discarded" };
}
