import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DaemonRefusalError, YdocUpdateNotRecordedError } from "../live/daemonLiveAdapter";
import { YdocPendingEdits } from "./ydocPendingEdits";
import { YDOC_PENDING_MAX_BYTES, YDOC_PENDING_MAX_RECORDS } from "./ydocPendingLimits";

// Two edits by one client, the second typed after the first, and one by another client.
function edits(): { first: Uint8Array; dependent: Uint8Array; independent: Uint8Array } {
  const doc = new Y.Doc();
  const text = doc.getText("plainText");
  let before = Y.encodeStateVector(doc);
  text.insert(0, "a");
  const first = Y.encodeStateAsUpdate(doc, before);
  before = Y.encodeStateVector(doc);
  text.insert(1, "b");
  const dependent = Y.encodeStateAsUpdate(doc, before);
  const other = new Y.Doc();
  other.getText("plainText").insert(0, "z");
  return { first, dependent, independent: Y.encodeStateAsUpdate(other) };
}

describe("YdocPendingEdits", () => {
  it("refuses an edit with the later edits that build on it, and tells the observer once", () => {
    const observe = vi.fn();
    const list = new YdocPendingEdits(observe);
    const { first, dependent, independent } = edits();
    const a = list.admit(first, { idempotencyKey: "a" });
    const z = list.admit(independent, { idempotencyKey: "z" });
    const b = list.admit(dependent, { idempotencyKey: "b" });
    const error = new Error("refused");

    expect(list.settle(a, { kind: "refused", error })).toEqual([a, b]);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledWith([a, b], { kind: "refused", error });
    expect([...list]).toEqual([z]);
    expect(b.outcome).toEqual({ kind: "refused", error });
    expect(list.settle(a, { kind: "acknowledged", lane: "journal" })).toEqual([]);
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it("drops only a droppable edit no send may have recorded", () => {
    const list = new YdocPendingEdits();
    const { first, dependent, independent } = edits();
    const typed = list.admit(first, { idempotencyKey: "typed" });
    const uncertain = list.admit(independent, { idempotencyKey: "uncertain" }, true);
    uncertain.mayHaveRecorded = true;
    const unrecorded = list.admit(dependent, { idempotencyKey: "unrecorded" }, true);

    expect(list.dropIfUnrecorded(typed)).toBe(false);
    expect(list.dropIfUnrecorded(uncertain)).toBe(false);
    expect(list.dropIfUnrecorded(unrecorded)).toBe(true);
    expect(unrecorded.outcome).toMatchObject({
      kind: "refused",
      error: expect.any(YdocUpdateNotRecordedError),
    });
    expect([...list]).toEqual([typed, uncertain]);
  });

  it("forgets discarded edits without telling the observer", () => {
    const observe = vi.fn();
    const list = new YdocPendingEdits(observe);
    const { first } = edits();
    const edit = list.admit(first, { idempotencyKey: "a" });
    const error = new Error("lineage changed");

    list.discard("all", error);
    expect(list.size).toBe(0);
    expect(edit.outcome).toEqual({ kind: "refused", error });
    expect(observe).not.toHaveBeenCalled();
  });

  it("refuses an edit past the record or byte bound and admits again once one leaves", () => {
    const list = new YdocPendingEdits();
    const update = new Uint8Array(1);
    const admitted = Array.from({ length: YDOC_PENDING_MAX_RECORDS }, (_, index) =>
      list.admit(update, { idempotencyKey: String(index) }),
    );
    expect(() => list.admit(update, { idempotencyKey: "over" })).toThrow(DaemonRefusalError);
    list.settle(admitted[0]!, { kind: "acknowledged", lane: "journal" });
    expect(list.admit(update, { idempotencyKey: "after" }).idempotencyKey).toBe("after");

    // An update counts as its base64 in UTF-16: 8 bytes for every 3, so two
    // of these fill the bound exactly.
    const large = new YdocPendingEdits();
    const half = ((YDOC_PENDING_MAX_BYTES / 8) * 3) / 2;
    large.admit(new Uint8Array(half), { idempotencyKey: "first" });
    expect(() => large.admit(new Uint8Array(half), { idempotencyKey: "second" })).not.toThrow();
    expect(() => large.admit(new Uint8Array(3), { idempotencyKey: "third" })).toThrow(
      "pending-edits-limit",
    );
  });
});
