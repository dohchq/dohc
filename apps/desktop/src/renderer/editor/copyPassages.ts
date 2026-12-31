import type { Node } from "@tiptap/pm/model";
import type { EditorState } from "@tiptap/pm/state";
import type { BodySequenceModules } from "./collaborationExtensions";
import type { Passage } from "./copyReceipt";

type Anchor = { item: { client: number; clock: number } | null } | null;

function id(anchor: Anchor) {
  return anchor?.item ? anchor.item.client + "." + anchor.item.clock : "-";
}

type RichNode = {
  type: string;
  marks?: { type: string }[];
  text?: string;
  content?: RichNode[];
};

// Typed punctuation can reload as unmarked text joined to its neighbors.
// Rejoin only runs with the same remaining marks, including link attributes.
function canonical(node: RichNode): RichNode {
  const { content, marks, ...rest } = node;
  const result: RichNode = rest;
  const kept = marks?.filter((mark) => mark.type !== "literalPunctuation");
  if (kept?.length) result.marks = kept;
  if (content) {
    result.content = [];
    for (const child of content) {
      const next = canonical(child);
      const prev = result.content.at(-1);
      if (
        prev?.type === "text" &&
        next.type === "text" &&
        JSON.stringify(prev.marks) === JSON.stringify(next.marks)
      )
        prev.text = prev.text! + next.text!;
      else result.content.push(next);
    }
  }
  return result;
}

// Use ProseMirror offsets, never Markdown offsets. Opaque blocks can delimit
// runs of prose but can't contribute text to a restored selection.
export function copyBlocks(doc: Node) {
  const blocks: { key: string; text?: string }[] = [];
  doc.forEach((node) => {
    let plain = node.type.name === "paragraph";
    if (plain) {
      node.forEach((child) => {
        if (!child.isText || child.marks.some((mark) => mark.type.name !== "literalPunctuation"))
          plain = false;
      });
    }
    if (plain) {
      const text = node.textContent;
      blocks.push({ key: "p" + text, text });
    } else blocks.push({ key: "o" + JSON.stringify(canonical(node.toJSON())) });
  });
  return blocks;
}

// Index the editor only while reviewing. Keep identities, never the private
// words either side of a selection. Both edge letters of a partial selection
// and all its paragraph boundaries must survive in order. A missing boundary
// needs an explicit new selection, even when another paragraph looks identical.
export function passages(
  state: EditorState,
  positions: BodySequenceModules["editor"],
  leaf: (node: Node) => string,
) {
  const { doc, selection } = state;
  const blocks: { start: number; end: number; key: string; top?: number }[] = [];
  const byKey = new Map<string, number>();
  const byTop = new Map<number, number>();
  const clients = new Set<string>();
  doc.descendants((node, pos, parent, index) => {
    if (!node.isTextblock) return;
    const key = id(positions.bodySequenceBlockAnchor(state, pos));
    const top = parent === doc ? index : undefined;
    if (top !== undefined) byTop.set(top, blocks.length);
    clients.add(key.split(".")[0]!);
    byKey.set(key, byKey.has(key) || key === "-" ? -1 : blocks.length);
    blocks.push({ start: pos + 1, end: pos + 1 + node.content.size, key, top });
    return false;
  });

  function capture(
    from: number,
    to: number,
    first = blocks.findIndex((block) => block.end >= from),
    last = blocks.findIndex((block) => block.end >= to),
  ): Passage | null {
    if (from >= to) return null;
    const a = blocks[first];
    const b = blocks[last];
    if (!a || !b || a.start > from || b.start > to || a.end < from || b.end < to) return null;
    const text = doc.textBetween(from, to, "\n", leaf);
    if (!text.trim()) return null;
    const left = from - a.start;
    const right = b.end - to;
    // At a paragraph edge there is no outside letter. Pin the first or
    // last selected item so a new prefix or suffix invalidates the match.
    const before = id(positions.bodySequenceAnchor(state, left ? from : from + 1, -1));
    const after = id(positions.bodySequenceAnchor(state, to, right ? 0 : -1));
    const keys = blocks.slice(first, last + 1).map((block) => block.key);
    const place = [left, right, before, after, keys.join(",")].join("/");
    return { text, place };
  }

  function resolve(place: string, checkEdgeEdit?: (text: string) => boolean) {
    const [left, right, before, after, keys] = place.split("/");
    if (!Number.isSafeInteger(Number(left)) || !Number.isSafeInteger(Number(right))) return null;
    if (!keys || (Number(left) && before === "-") || (Number(right) && after === "-")) return null;
    const ids = keys.split(",");
    const start = byKey.get(ids[0]!);
    if (start === undefined || start < 0 || ids.some((key, i) => byKey.get(key) !== start + i))
      return null;
    const end = start + ids.length - 1;
    const from = blocks[start]!.start + Number(left);
    const to = blocks[end]!.end - Number(right);
    const live = capture(from, to, start, end);
    if (!live) return null;
    const [, , first, last] = live.place.split("/");
    if (first === "-" || last === "-") return null;
    if (live.place === place) return live;
    // A changed endpoint (or an old receipt with no endpoint item) needs
    // independent proof from the original quotation. An outside letter or
    // paragraph boundary may never be substituted this way.
    if (
      !checkEdgeEdit ||
      start !== end ||
      !/^(?:0\/\d+|\d+\/0)\/(?:-|\d+\.\d+)\/(?:-|\d+\.\d+)\/\d+\.\d+$/.test(place) ||
      (left !== "0" && before !== first) ||
      (right !== "0" && after !== last)
    )
      return null;
    return checkEdgeEdit(live.text) ? live : null;
  }
  return {
    selected:
      selection.empty || selection.ranges.length !== 1
        ? null
        : capture(selection.from, selection.to),
    resolve,
    snapshot: () => copyBlocks(doc),
    // Losing a boundary in a still-live document is evidence against a
    // match. Only try History when the old client itself has disappeared.
    retired(place: string) {
      const key = place.split("/")[4];
      return !!key && /^\d+\.\d+$/.test(key) && !clients.has(key.split(".")[0]!);
    },
    top(place: string) {
      const index = byKey.get(place.split("/")[4]!);
      return index === undefined ? undefined : blocks[index]?.top;
    },
    at(top: number, left: number, right: number) {
      const index = byTop.get(top);
      if (index === undefined) return null;
      const block = blocks[index]!;
      const live = capture(block.start + left, block.end - right, index, index);
      return live && resolve(live.place);
    },
  };
}
