import type {
  DohcDesktopBridge,
  EngineMomentRecord,
  HistoryCursor,
} from "../../ipc/bridgeContract";
import type { copyBlocks, passages } from "./copyPassages";
import {
  samePassage,
  type Copy,
  type Passage,
  type SavedPlace,
  type Source,
} from "./copyReceipt.ts";

type Blocks = ReturnType<typeof copyBlocks>;
type Index = ReturnType<typeof passages>;
type Range = { block: number; left: number; right: number };

function unique(blocks: Blocks) {
  const found = new Map<string, number>();
  blocks.forEach(({ key }, i) => found.set(key, found.has(key) ? -1 : i));
  return found;
}

// For insertions or deletions, the shorter run must survive in order. A
// match is forced only if the earliest and latest complete embeddings agree.
// This also catches [X, X, Notes] -> [X], where a common prefix misleads.
function survivors(short: Blocks, long: Blocks, keep: (i: number, j: number) => void) {
  const earliest: number[] = [];
  let j = 0;
  for (const block of short) {
    while (j < long.length && long[j]!.key !== block.key) j++;
    if (j === long.length) return;
    earliest.push(j++);
  }
  j = long.length;
  for (let i = short.length - 1; i >= 0; i--) {
    j--;
    while (long[j]!.key !== short[i]!.key) j--;
    if (earliest[i] === j) keep(i, j);
  }
}

// Exact common blocks occurring once on each side divide a save into
// independent gaps. Reject reordering and gaps with multiple replacements.
function align(before: Blocks, after: Blocks) {
  const a = unique(before);
  const b = unique(after);
  const next = new Map<number, number>();
  let start = 0;
  let other = 0;
  for (let end = 0; end <= before.length; end++) {
    const key = before[end]?.key;
    if (key !== undefined && a.get(key) !== end) continue;
    const stop = key === undefined ? after.length : b.get(key);
    if (stop === undefined || stop < 0) continue;
    if (stop < other) return null;
    const n = end - start;
    const m = stop - other;
    if (n < m) {
      survivors(before.slice(start, end), after.slice(other, stop), (i, j) =>
        next.set(start + i, other + j),
      );
    } else if (n > m) {
      survivors(after.slice(other, stop), before.slice(start, end), (i, j) =>
        next.set(start + j, other + i),
      );
    } else if (n) {
      let changed = false;
      let ambiguous = false;
      for (let i = 0; i < n; i++) {
        if (before[start + i]!.key === after[other + i]!.key) continue;
        const old = before[start + i]!.key;
        const replacement = after[other + i]!.key;
        // A replacement found elsewhere can be a move. Losing or gaining
        // a twin anywhere in this gap also makes the other match uncertain.
        if (
          changed ||
          a.has(replacement) ||
          b.get(replacement) !== other + i ||
          after.slice(other, stop).some((block) => block.key === old)
        ) {
          ambiguous = true;
          break;
        }
        changed = true;
      }
      if (!ambiguous) {
        for (let i = 0; i < n; i++) next.set(start + i, other + i);
      }
    }
    // Finding the only copy of a sentence elsewhere in a rewritten note
    // isn't sufficient. It must also keep a neighbor or a document edge.
    if (
      key !== undefined &&
      (before[end - 1]?.key === after[stop - 1]?.key ||
        before[end + 1]?.key === after[stop + 1]?.key)
    )
      next.set(end, stop);
    start = end + 1;
    other = stop + 1;
  }
  return next;
}

function textAt(blocks: Blocks, { block, left, right }: Range) {
  const text = blocks[block]?.text;
  if (text === undefined || left + right >= text.length) return;
  return text.slice(left, text.length - right);
}

// An edit outside the selection can leave the wrong occurrence in the
// common prefix or suffix. Look for a twin that crosses into the changed
// span, including one that shares part of the unchanged text.
function touchesTwin(text: string, quote: string, prefix: number, suffix: number) {
  const at = text.indexOf(quote, Math.max(0, prefix - quote.length + 1));
  return at !== -1 && at < text.length - suffix;
}

// A small edit elsewhere in this paragraph may shift the selected words.
// A correction inside them must be a small substitution with surviving prose.
// Never widen a selection to include a new prefix, suffix, or adjacent lines.
function follow(old: string, now: string, range: Range): Range | null {
  if (old === now) return range;
  const { left, right } = range;
  let head = 0;
  let tail = 0;
  const shortest = Math.min(old.length, now.length);
  while (head < shortest && old[head] === now[head]) head++;
  while (tail < shortest && old.at(-1 - tail) === now.at(-1 - tail)) tail++;
  // When more than one edit position fits, trust only the characters
  // that are on the same side of every possible edit.
  const insertionOrDeletion = head + tail >= shortest;
  const overlap = Math.max(0, head + tail - shortest);
  head -= overlap;
  tail -= overlap;
  const delta = now.length - old.length;
  const quote = old.slice(left, old.length - right);
  const editAfter = head > old.length - right;
  if (editAfter || tail > old.length - left) {
    if (touchesTwin(old, quote, head, tail) || touchesTwin(now, quote, head, tail)) return null;
    return editAfter ? { ...range, right: right + delta } : { ...range, left: left + delta };
  }
  if (head < left || tail < right) return null;
  if (!samePassage(quote, now.slice(left, now.length - right))) return null;
  if (delta > 0 && (!head || !tail)) return null;
  if (insertionOrDeletion && (head === left || tail === right)) return null;
  const prefix = old.slice(0, head);
  const suffix = old.slice(old.length - tail);
  if (!/[\p{L}\p{N}]\s/u.test(prefix) && !/\s[\p{L}\p{N}]/u.test(suffix)) return null;
  const removed = old.slice(prefix.length, old.length - suffix.length);
  const added = now.slice(prefix.length, now.length - suffix.length);
  if (/\s/.test(removed) || /\s/.test(added)) {
    // Two-word replacements such as a new meeting place need unchanged
    // prose on BOTH sides inside the selection. Never absorb extra words.
    const pair = /^[\p{L}\p{M}]+ [\p{L}\p{M}]+$/u;
    if (
      !pair.test(removed) ||
      !pair.test(added) ||
      !/[\p{L}\p{N}]\s/u.test(prefix.slice(left)) ||
      !/\s[\p{L}\p{N}]/u.test(suffix.slice(0, suffix.length - right))
    )
      return null;
  }
  return range;
}

function location(copy: Copy, block: number, blocks: Blocks): Range | null {
  const place = copy.anchor ?? copy.place;
  const offsets = /^(\d+)\/(\d+)\/(?:-|\d+\.\d+)\/(?:-|\d+\.\d+)\/\d+\.\d+$/.exec(place);
  if (!offsets) return null;
  const range = { block, left: Number(offsets[1]), right: Number(offsets[2]) };
  return textAt(blocks, range) === copy.text ? range : null;
}

function advance(tracked: Map<Copy, Range>, before: Blocks, after: Blocks) {
  const next = align(before, after);
  for (const [copy, range] of tracked) {
    const block = next?.get(range.block);
    const now = block === undefined ? undefined : after[block]?.text;
    const moved =
      now !== undefined && block !== undefined
        ? follow(before[range.block]!.text!, now, { ...range, block })
        : null;
    if (moved && textAt(after, moved)?.trim()) tracked.set(copy, moved);
    else tracked.delete(copy);
  }
}

type History = Pick<DohcDesktopBridge, "listEngineMoments" | "readEngineMoment">;
type Page = Source & { workspaceId: string };
type Review = { restored: Map<Copy, Passage>; saved?: SavedPlace; notice?: string };

// The month fixture exercises 2,978 saves. Bound both IPC calls and retained
// text, since a short history can still contain large Markdown documents.
const MAX_SAVES = 4096;
const MAX_TEXT = 16 * 1024 * 1024;

export async function listCopyMoments(
  api: Pick<History, "listEngineMoments">,
  { workspaceId, objectId }: Pick<Page, "workspaceId" | "objectId">,
  signal: AbortSignal,
  cursor?: HistoryCursor,
  limit = 50,
) {
  const list = () =>
    api.listEngineMoments({ workspaceId, objectId, limit, ...(cursor && { cursor }) });
  signal.throwIfAborted();
  let page = await list();
  // A live edit can temporarily put History into "updating". Retry only
  // that page, never the receipt write or clipboard action.
  for (const delay of [100, 250]) {
    if (!("status" in page) || page.status !== "updating") break;
    signal.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, delay));
    signal.throwIfAborted();
    page = await list();
  }
  signal.throwIfAborted();
  return page;
}

function admitted(m: EngineMomentRecord, source: Page, newer?: EngineMomentRecord) {
  return (
    m.objectId === source.objectId &&
    m.versionId === "main" &&
    !m.protected &&
    !m.fromOutsideFolder &&
    m.contentKind !== "binary" &&
    (m.operation === "write" || m.operation === "rename") &&
    (m.origin === "ydoc" || m.origin === "local-file" || m.origin === "api") &&
    (m.path === (newer?.path ?? source.path) || newer?.operation === "rename")
  );
}

// Receipt ids are lookup hints, never read capabilities. Find the newest
// uninterrupted run on this object, stopping at the oldest requested save.
async function listedSaves(
  api: History,
  source: Page,
  signal: AbortSignal,
  wanted: Map<string, Copy[]>,
  preparing: boolean,
  result: Review,
) {
  const rows: EngineMomentRecord[] = [];
  const seen = new Set<string>();
  let remaining = wanted.size;
  let count = preparing ? 1 : 0;
  let cursor: HistoryCursor | undefined;
  pages: do {
    const limit = remaining ? Math.min(50, MAX_SAVES + 1 - rows.length) : 1;
    const page = await listCopyMoments(api, source, signal, cursor, limit);
    if ("status" in page || page.activeVersionId !== "main") return [];
    if (!page.moments.length) break;
    for (const m of page.moments) {
      const newer = rows.at(-1);
      if (seen.has(m.id) || (newer && m.momentOrder >= newer.momentOrder)) return [];
      if (!admitted(m, source, newer)) break pages;
      if (rows.length === MAX_SAVES) {
        result.notice =
          `History has at least ${rows.length + 1} saves. Checked the latest ${MAX_SAVES} saves. ` +
          "Select any missing passage again.";
        break pages;
      }
      seen.add(m.id);
      rows.push(m);
      if (wanted.has(m.id)) {
        count = rows.length;
        remaining--;
      }
      if (!remaining) break pages;
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return rows.slice(0, count);
}

// Walk backwards so an older restore, unreadable save or broken preimage
// cannot invalidate any more recent copy. The detail IPC can omit objectId.
// Bind it to the listed row including the destination path of a rename.
async function readChain(
  api: History,
  workspaceId: string,
  signal: AbortSignal,
  rows: EngineMomentRecord[],
  result: Review,
) {
  const texts: string[] = [];
  let expected: string | null | undefined;
  let size = 0;
  for (const m of rows) {
    if (expected === null) break;
    signal.throwIfAborted();
    try {
      const read = await api.readEngineMoment({ workspaceId, momentId: m.id });
      signal.throwIfAborted();
      if ("status" in read && read.status === "policy-unreadable") return [];
      const { moment } = read;
      if (
        !moment ||
        moment.id !== m.id ||
        moment.versionId !== m.versionId ||
        moment.path !== m.path ||
        moment.operation !== m.operation ||
        moment.origin !== m.origin ||
        (moment.objectId !== undefined && moment.objectId !== m.objectId) ||
        moment.protected ||
        moment.fromOutsideFolder ||
        moment.contentKind === "binary" ||
        moment.afterBinary ||
        moment.beforeBinary ||
        moment.syncRecordOnly ||
        typeof moment.afterText !== "string" ||
        (m.operation === "rename" && moment.beforeText !== moment.afterText) ||
        (expected !== undefined && moment.afterText !== expected)
      )
        break;
      size += moment.afterText.length;
      if (size > MAX_TEXT) {
        result.notice =
          `Checking older copies would take ${size} UTF-16 code units. ` +
          `The review limit is ${MAX_TEXT} UTF-16 code units. Select any missing passage again.`;
        break;
      }
      texts.push(moment.afterText);
      expected = moment.beforeText ?? null;
    } catch {
      signal.throwIfAborted();
      break;
    }
  }
  return texts;
}

export async function copyHistory(
  api: History,
  source: Page,
  signal: AbortSignal,
  index: Index,
  parse: (markdown: string) => Blocks,
  latest: Copy[],
  preparing?: Copy,
) {
  signal.throwIfAborted();
  const restored = new Map<Copy, Passage>();
  const result: Review = { restored };
  const wanted = new Map<string, Copy[]>();
  const edges = new Map<string, Passage | null>();
  for (const copy of latest) {
    const anchor = copy.anchor ?? copy.place;
    if (!index.retired(anchor)) {
      // Replacing an endpoint word can retire a character but leave the
      // live block intact. Apply the same quotation test as after restart.
      if (!/^(0\/|\d+\/0\/)/.test(anchor)) continue;
      const key = anchor + "\n" + copy.text;
      if (!edges.has(key)) {
        const match = index.resolve(anchor, (text) =>
          Boolean(follow(copy.text, text, { block: 0, left: 0, right: 0 })),
        );
        edges.set(key, match);
      }
      const match = edges.get(key);
      if (match && match.place !== anchor) restored.set(copy, match);
      continue;
    }
    if (!copy.saved) continue;
    const group = wanted.get(copy.saved.moment) ?? [];
    group.push(copy);
    wanted.set(copy.saved.moment, group);
  }
  const place = preparing && (preparing.anchor ?? preparing.place);
  const top =
    place && index.resolve(place)?.text === preparing?.text ? index.top(place) : undefined;
  if (!wanted.size && top === undefined) return result;

  const tracked = new Map<Copy, Range>();
  let prior: Blocks | undefined;
  try {
    const rows = await listedSaves(api, source, signal, wanted, top !== undefined, result);
    const texts = await readChain(api, source.workspaceId, signal, rows, result);
    // Replay only the proved suffix, sharing one alignment across audiences.
    // Keep two parsed documents and let a workspace switch interrupt parsing.
    let since = performance.now();
    for (let i = texts.length - 1; i >= 0; i--) {
      const m = rows[i]!;
      if (!tracked.size && !wanted.has(m.id) && (i || top === undefined)) continue;
      if (performance.now() - since >= 12) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        since = performance.now();
      }
      signal.throwIfAborted();
      let blocks: Blocks;
      try {
        blocks = parse(texts[i]!);
      } catch {
        tracked.clear();
        prior = undefined;
        continue;
      }
      if (prior && tracked.size) advance(tracked, prior, blocks);
      for (const copy of wanted.get(m.id) ?? []) {
        const range = location(copy, copy.saved!.block, blocks);
        if (range) tracked.set(copy, range);
      }
      prior = blocks;
      if (!i) {
        const live = index.snapshot();
        if (live.length !== blocks.length || live.some((b, j) => b.key !== blocks[j]!.key))
          return result;
        if (preparing && top !== undefined && location(preparing, top, blocks))
          result.saved = { moment: m.id, block: top };
        const matches = new Map<string, Passage | null>();
        for (const [copy, range] of tracked) {
          const { block, left, right } = range;
          const key = [block, left, right].join("/");
          if (!matches.has(key)) matches.set(key, index.at(block, left, right));
          const match = matches.get(key);
          if (match && match.text === textAt(blocks, range)) restored.set(copy, match);
        }
      }
    }
  } catch {
    // Live anchors and explicit selection remain usable if History is
    // unavailable. Never swallow a session switch.
    signal.throwIfAborted();
  }
  return result;
}
