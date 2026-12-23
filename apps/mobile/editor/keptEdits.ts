import { yDocToMarkdown } from "@dohc/ydoc-projection";
import { BODY_SEQUENCE_FIELD, declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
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
 * Whether the kept updates go into `doc` whole and nobody changed since what they changed. `seen` is the page's snapshot
 * with them in it. What this refuses, the person is asked about, so it refuses too much rather than too little:
 * - a property or block setting that was also set or removed since, as it holds one value;
 * - a word the others changed too, as both changes would run together;
 * - text put next to something deleted since, as the end of a line that's gone would join the line above;
 * - a deletion next to something written since.
 */
export function fits(doc: Y.Doc, updates: readonly Uint8Array[], seen: Uint8Array): boolean {
  const copy = new Y.Doc({ gc: false });
  try {
    declareBodySequence(copy);
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    const kept = Y.mergeUpdates([...updates]);
    const { ds } = Y.decodeUpdate(kept);
    const then = Y.decodeSnapshot(seen);
    const before = Y.snapshot(copy);
    const has = ({ sv }: Y.Snapshot, { client, clock }: Y.ID) => clock < (sv.get(client) ?? 0);
    const named = (client: number, clock: number, len = 1) => {
      for (let at = clock; at < clock + len; at += 1)
        if (!Y.isDeleted(ds, Y.createID(client, at))) return false;
      return true;
    };
    /** A setting someone else removed or replaced since, that the kept edits also replace or remove. */
    const contested = (struct: Y.Item | Y.GC) => {
      if (!(struct instanceof Y.Item) || struct.parentSub === null) return false;
      const { origin } = struct;
      if (!has(before, struct.id))
        return (
          origin !== null &&
          named(origin.client, origin.clock) &&
          has(before, origin) &&
          Y.isDeleted(before.ds, origin)
        );
      if (struct.deleted || has(then, struct.id)) return false;
      let { left } = struct;
      while (left && !(has(then, left.id) && has(before, left.id))) left = left.left;
      return left !== null && named(left.id.client, left.id.clock);
    };
    let whole = false;
    // Read before the transaction ends, when Yjs may tidy formatting marks of its own accord.
    copy.transact((transaction) => {
      Y.applyUpdate(copy, kept);
      whole =
        !copy.store.pendingStructs &&
        !copy.store.pendingDs &&
        [...transaction.deleteSet.clients].every(([client, ranges]) =>
          ranges.every(({ clock, len }) => named(client, clock, len)),
        ) &&
        [...copy.store.clients.values()].every((structs) =>
          structs.every(
            (struct) =>
              !contested(struct) &&
              (!struct.deleted ||
                has(before, struct.id) ||
                named(struct.id.client, struct.id.clock, struct.length)),
          ),
        ) &&
        !wordsClash(copy.getText(BODY_SEQUENCE_FIELD), then, before, named);
    });
    return whole;
  } catch {
    return false;
  } finally {
    copy.destroy();
  }
}

/**
 * Whether the phone and the others changed the same words. Between two spaces or line starts that both pages still have,
 * one side typed and the other deleted, or both replaced the same text. Or what both typed now makes one word.
 */
function wordsClash(
  sequence: Y.Text,
  then: Y.Snapshot,
  before: Y.Snapshot,
  phoneDeleted: (client: number, clock: number) => boolean,
): boolean {
  const between = { typed: false, deleted: false, theyTyped: false, theyDeleted: false };
  const word = { typed: false, theyTyped: false };
  let bothDeleted = false;
  for (let item = sequence._start; item; item = item.right) {
    if (!item.countable && !item.deleted) continue;
    const { content } = item;
    const { client, clock } = item.id;
    const thenHad = then.sv.get(client) ?? 0;
    const beforeHad = before.sv.get(client) ?? 0;
    for (let at = clock; at < clock + item.length; at += 1) {
      const id = Y.createID(client, at);
      const onPhone = at < thenHad && !Y.isDeleted(then.ds, id);
      const onTheirs = at < beforeHad && !Y.isDeleted(before.ds, id);
      const edge = !(content instanceof Y.ContentString) || /\s/.test(content.str[at - clock]!);
      if (onPhone && onTheirs) {
        if (!edge) continue;
        between.typed = between.deleted = between.theyTyped = between.theyDeleted = false;
        word.typed = word.theyTyped = bothDeleted = false;
        continue;
      }
      if (onPhone && at < beforeHad) between.theyDeleted = true;
      else if (onTheirs && at < thenHad) between.deleted = true;
      else if (onPhone || onTheirs) {
        if (edge) word.typed = word.theyTyped = false;
        else if (onPhone) word.typed = true;
        else word.theyTyped = true;
        if (onPhone) between.typed = true;
        else between.theyTyped = true;
      } else bothDeleted ||= at < beforeHad && phoneDeleted(client, at);
      if (
        (between.typed && between.theyDeleted) ||
        (between.theyTyped && between.deleted) ||
        (between.typed && between.theyTyped && bothDeleted) ||
        (word.typed && word.theyTyped)
      )
        return true;
    }
  }
  return false;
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
              seen: toBase64(Y.encodeSnapshot(Y.snapshot(made.doc))),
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
      const { id, lineage, updates, seen } = offered.shift()!;
      const bytes = updates.map(fromBase64);
      const put =
        lineage === made.state().binding?.lineageClaimId && fits(made.doc, bytes, fromBase64(seen));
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
