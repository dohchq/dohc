import { DaemonRefusalError, YdocUpdateNotRecordedError } from "../live/daemonLiveAdapter";
import { YDOC_PENDING_MAX_BYTES, YDOC_PENDING_MAX_RECORDS } from "./ydocPendingLimits";
import { ydocUpdateDependsOn } from "./ydocUpdateDependencies";
import type { ChangeAttributionWire } from "./ydocWireContract";

export type YdocEditOutcome =
  | { readonly kind: "acknowledged"; readonly lane: "journal" | "owner-outbox" }
  | { readonly kind: "refused"; readonly error: unknown };

export interface YdocEditOptions {
  readonly idempotencyKey: string;
  readonly actorOriginId?: string;
  readonly attribution?: ChangeAttributionWire;
  readonly trustedAutomationDraft?: boolean;
}

/** One local edit the engine has not answered yet, shared by every session that sends it. */
export interface YdocPendingEdit extends YdocEditOptions {
  readonly update: Uint8Array;
  // A keyed write its caller can retry: dropped when the engine provably
  // recorded none of it.
  readonly droppable: boolean;
  // Set by any session whose send of this edit failed other than busy. Never
  // cleared: one send that may have landed is enough to keep the edit.
  mayHaveRecorded: boolean;
  // Set once, when the edit leaves the list. Undefined while it is pending.
  readonly outcome: YdocEditOutcome | undefined;
}

type Edit = { -readonly [K in keyof YdocPendingEdit]: YdocPendingEdit[K] };

/** An edit that belongs to no list. */
export function detachedYdocEdit(update: Uint8Array, idempotencyKey: string): YdocPendingEdit {
  return { update, idempotencyKey, droppable: false, mayHaveRecorded: false, outcome: undefined };
}

// The memory an edit holds while it waits, in the units the adapter has
// always bounded: its update as base64 in UTF-16, and its author.
function retainedBytes(edit: YdocPendingEdit): number {
  return (
    Math.ceil(edit.update.byteLength / 3) * 8 +
    (edit.actorOriginId?.length ?? 0) * 2 +
    (edit.attribution ? JSON.stringify(edit.attribution).length * 2 : 0)
  );
}

/**
 * The one list of a live document's unacknowledged local edits. A restart-safe
 * session keeps one across every engine session it opens, so an edit's
 * membership, its outcome and whether it may have been recorded live in one
 * place. Edits leave only through `settle`, `dropIfUnrecorded` or `discard`.
 */
export class YdocPendingEdits {
  // Insertion order is admission order.
  private readonly edits = new Map<YdocPendingEdit, number>();
  private retained = 0;

  // `observe` runs synchronously, after the edits have left and before the
  // call that removed them returns. It must not throw: the settling session
  // restores its document after it.
  constructor(
    private readonly observe?: (
      edits: readonly YdocPendingEdit[],
      outcome: YdocEditOutcome,
    ) => void,
  ) {}

  get size(): number {
    return this.edits.size;
  }

  [Symbol.iterator](): IterableIterator<YdocPendingEdit> {
    return this.edits.keys();
  }

  admit(update: Uint8Array, options: YdocEditOptions, droppable = false): YdocPendingEdit {
    const edit: YdocPendingEdit = {
      update,
      idempotencyKey: options.idempotencyKey,
      ...(options.actorOriginId ? { actorOriginId: options.actorOriginId } : {}),
      ...(options.attribution ? { attribution: structuredClone(options.attribution) } : {}),
      ...(options.trustedAutomationDraft ? { trustedAutomationDraft: true } : {}),
      droppable,
      mayHaveRecorded: false,
      outcome: undefined,
    };
    const bytes = retainedBytes(edit);
    if (
      this.edits.size >= YDOC_PENDING_MAX_RECORDS ||
      bytes > YDOC_PENDING_MAX_BYTES - this.retained
    ) {
      throw new DaemonRefusalError(
        { code: "LIMIT_EXCEEDED", retry: "no", message: "pending-edits-limit" },
        undefined,
      );
    }
    this.edits.set(edit, bytes);
    this.retained += bytes;
    return edit;
  }

  /**
   * Record the engine's answer. A refusal also removes every later pending
   * edit that builds on the refused one. Returns the edits that left, which
   * is none when the edit had already left.
   */
  settle(edit: YdocPendingEdit, outcome: YdocEditOutcome): readonly YdocPendingEdit[] {
    if (!this.edits.has(edit)) return [];
    const settled = [edit];
    if (outcome.kind === "refused") {
      const refused = [edit.update];
      let later = false;
      for (const pending of this.edits.keys()) {
        if (pending === edit) later = true;
        else if (later && refused.some((update) => ydocUpdateDependsOn(pending.update, update))) {
          refused.push(pending.update);
          settled.push(pending);
        }
      }
    }
    for (const left of settled) this.remove(left, outcome);
    this.observe?.(settled, outcome);
    return settled;
  }

  /**
   * Refuse a droppable edit the engine provably recorded none of, so its
   * caller can retry it under a new key. Keeps an edit any send may have
   * recorded: a retry of that one could land twice.
   */
  dropIfUnrecorded(edit: YdocPendingEdit): boolean {
    if (!this.edits.has(edit) || !edit.droppable || edit.mayHaveRecorded) return false;
    this.settle(edit, { kind: "refused", error: new YdocUpdateNotRecordedError() });
    return true;
  }

  /** Remove edits without telling the observer, when a lineage change voids them. */
  discard(edits: Iterable<YdocPendingEdit> | "all", error: unknown): void {
    for (const edit of edits === "all" ? [...this.edits.keys()] : [...edits]) {
      if (this.edits.has(edit)) this.remove(edit, { kind: "refused", error });
    }
  }

  private remove(edit: YdocPendingEdit, outcome: YdocEditOutcome): void {
    this.retained -= this.edits.get(edit)!;
    this.edits.delete(edit);
    (edit as Edit).outcome = outcome;
  }
}
