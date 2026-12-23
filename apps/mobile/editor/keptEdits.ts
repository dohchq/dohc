import { yDocToMarkdown } from "@dohc/ydoc-projection";
import { declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import * as Y from "yjs";
import { fromBase64, toBase64, type KeepMessage, type OfferedEdits } from "../src/pages/liveBridge";
import { opensFormat } from "./format";
import type { LiveProvider } from "./liveAdapter";

// The edits the server hasn't confirmed, for the app to keep on the phone (src/pages/pageDrafts.ts), and the ones it
// kept from an earlier web view, put back once the page is live. Yjs names each change, so one the server already has
// changes nothing when it's put back.

/** An edit the server hasn't confirmed for this long is kept. On a healthy connection few are. */
const KEEP_MS = 500;
/** While someone types, writing out the page takes at most a tenth of the time. A long one takes a phone a while. */
const WRITE_SHARE = 10;
const KEPT = Symbol("kept-edits");
/** What a stop says of the edits themselves: the server would refuse them again. */
const REFUSALS: readonly (string | null)[] = [
  "invalid-update",
  "provenance-refused",
  "pending-update-limit",
  "delivery-attempt-limit",
];

/**
 * Whether the kept updates go into `doc` whole, and undo nothing done since: a property or block setting has one value,
 * so of two set apart one would replace the other unseen, one removed since would come back, and text put in a place
 * that's gone would go with it.
 */
export function fits(doc: Y.Doc, updates: readonly Uint8Array[]): boolean {
  const copy = new Y.Doc({ gc: false });
  try {
    declareBodySequence(copy);
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    const kept = Y.mergeUpdates([...updates]);
    const { ds } = Y.decodeUpdate(kept);
    const named = (client: number, clock: number, len: number) => {
      for (let at = clock; at < clock + len; at += 1)
        if (!Y.isDeleted(ds, Y.createID(client, at))) return false;
      return true;
    };
    let whole = false;
    // Read before the transaction ends, when Yjs may tidy formatting marks of its own accord.
    copy.transact((transaction) => {
      Y.applyUpdate(copy, kept);
      const before = ({ client, clock }: Y.ID) =>
        clock < (transaction.beforeState.get(client) ?? 0) &&
        !transaction.deleteSet.clients
          .get(client)
          ?.some((range) => clock >= range.clock && clock < range.clock + range.len);
      // A kept setting that replaces one already gone from `doc`: someone else removed it since.
      const removed = (struct: Y.Item | Y.GC) =>
        struct instanceof Y.Item &&
        struct.parentSub !== null &&
        struct.origin !== null &&
        named(struct.origin.client, struct.origin.clock, 1) &&
        before(struct.origin);
      whole =
        !copy.store.pendingStructs &&
        !copy.store.pendingDs &&
        [...transaction.deleteSet.clients].every(([client, ranges]) =>
          ranges.every(({ clock, len }) => named(client, clock, len)),
        ) &&
        [...copy.store.clients].every(([client, structs]) => {
          const had = transaction.beforeState.get(client) ?? 0;
          return structs.every(
            (struct) =>
              struct.id.clock + struct.length <= had ||
              (!removed(struct) &&
                (!struct.deleted || named(client, struct.id.clock, struct.length))),
          );
        });
    });
    return whole;
  } catch {
    return false;
  } finally {
    copy.destroy();
  }
}

export function createKeptEdits(
  post: (message: KeepMessage) => void,
  /** The page shows this provider's document, and can edit it. */
  shows: (made: LiveProvider) => boolean,
) {
  let made: LiveProvider | undefined;
  let offered: OfferedEdits[] = [];
  let restored: string[] = [];
  let setAside: string[] = [];
  /** What the app was last told. */
  let told: { readonly updates: readonly Uint8Array[]; readonly refused: boolean } = {
    updates: [],
    refused: false,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let n = 0;
  /** The page as last written out, whether an edit has changed it since, and when it may be written out again. */
  let markdown = "";
  let old = true;
  let writeAt = 0;

  /** Tells the app what is unconfirmed now, if that changed. `last`: this may be the last chance to. */
  function tell(last = false) {
    clearTimeout(timer);
    timer = undefined;
    if (!made) return;
    const { status, reason, binding } = made.state();
    const updates = made.unconfirmed();
    const refused = status === "quarantined" && REFUSALS.includes(reason);
    const same =
      refused === told.refused &&
      updates.length === told.updates.length &&
      updates.every((update, at) => update === told.updates[at]);
    old ||= !same;
    // A page that moved to a format this version can't read keeps the last text it could.
    const write =
      old &&
      updates.length > 0 &&
      (last || status !== "live" || performance.now() >= writeAt) &&
      opensFormat(made.doc);
    if (same && !write && restored.length + setAside.length === 0) return;
    told = { updates, refused };
    if (write) {
      const from = performance.now();
      markdown = yDocToMarkdown(made.doc);
      old = false;
      writeAt = performance.now() + (performance.now() - from) * WRITE_SHARE;
    }
    post({
      kind: "keep",
      n: ++n,
      draft:
        updates.length > 0 && binding
          ? {
              lineage: binding.lineageClaimId,
              updates: updates.map(toBase64),
              markdown,
              refused,
            }
          : null,
      restored,
      setAside,
    });
    restored = [];
    setAside = [];
  }

  function watch() {
    const oldest = made?.unconfirmed()[0];
    if (timer !== undefined || !oldest) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (told.updates.length > 0 || made?.unconfirmed()[0] === oldest) tell();
      watch();
    }, KEEP_MS);
  }

  function restore() {
    const isLive = () => made?.state().status === "live";
    if (!made || !isLive() || !shows(made) || offered.length === 0) return;
    while (offered.length > 0 && isLive()) {
      const { id, lineage, updates } = offered.shift()!;
      const bytes = updates.map(fromBase64);
      const put = lineage === made.state().binding?.lineageClaimId && fits(made.doc, bytes);
      if (put) for (const update of bytes) Y.applyUpdate(made.doc, update, KEPT);
      // One the page couldn't take whole stops it, and never goes back by itself again.
      (put && isLive() ? restored : setAside).push(id);
    }
    tell();
  }

  return {
    /** The provider changed. */
    changed(next: LiveProvider) {
      made = next;
      const { status, unsent } = next.state();
      if (status === "live" && offered.length > 0) queueMicrotask(restore);
      if (status === "live" && unsent) watch();
      else tell();
    },
    tell,
    /** Edits the app kept from an earlier web view. They go in once the page is live. */
    offer(edits: readonly OfferedEdits[]) {
      offered.push(...edits);
      restore();
    },
  };
}
