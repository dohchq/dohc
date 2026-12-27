import type { JSONContent } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { parseRichdocMarkdown, readingLinkSpelling } from "@dohc/ydoc-projection";
import { isCaptureRecoveryOrigin } from "@dohc/workspace-contracts/engine";
import type { IdentityHue } from "@dohc/workspace-contracts/agent-hues";
import type { EngineMomentRecord } from "../../ipc/bridgeContract";
import { hueFor, neutralPresentation } from "../workbench/actorPresentation";
import { engineMomentAuthorName, engineOriginLabel } from "../workbench/EngineHistory";
import { momentProperties } from "../workbench/momentProperties";

export type ChangeActorKind = "agent" | "automation" | "collaborator";
export type ChangeMarkKind = "added" | "modified";
export type SafeChangeHue = Exclude<IdentityHue, "blue">;

export interface ChangeActorInfo {
  actorKind: ChangeActorKind;
  authorName: string;
  hue: SafeChangeHue | null;
}

export interface BlockChangeMark {
  id: string;
  afterIndex: number;
  afterBlockCount: number;
  textAnchor: string;
  nodeType: string;
  kind: ChangeMarkKind;
  beforeText: string;
  afterText: string;
  moment: EngineMomentRecord;
  authorName: string;
  actorKind: ChangeActorKind;
  hue: SafeChangeHue | null;
}

export interface ResolvedBlockChangeMark {
  mark: BlockChangeMark;
  pos: number;
  node: ProseMirrorNode;
}

const BLOCK_LCS_CELL_LIMIT = 250_000;
const CONTAINER_NODES = new Set([
  "bulletList",
  "orderedList",
  "taskList",
  "listItem",
  "taskItem",
  "blockquote",
  "callout",
  "table",
  "tableRow",
]);

export function classifyMomentActor(
  moment: EngineMomentRecord,
  options?: { receivedShare?: boolean },
): ChangeActorInfo | null {
  if (
    moment.operation !== "write" ||
    moment.protected === true ||
    moment.contentKind === "binary" ||
    moment.origin === "restore" ||
    isCaptureRecoveryOrigin(moment.origin)
  )
    return null;

  const receivedShare = options?.receivedShare === true;
  const { authors, authorPresentations: presentations } = moment;
  let actorKind: ChangeActorKind | null = null;
  let primaryIndex = 0;

  if (authors?.length) {
    let automationIndex = -1;
    let collaboratorIndex = -1;
    for (let i = 0; i < authors.length; i += 1) {
      const a = authors[i]!;
      if (a.kind === "agent") {
        actorKind = "agent";
        primaryIndex = i;
        break;
      }
      if (a.kind === "automation" && automationIndex < 0) automationIndex = i;
      else if (
        collaboratorIndex < 0 &&
        (a.kind === "named" ||
          a.kind === "link" ||
          a.kind === "public" ||
          (!receivedShare &&
            a.kind === "human" &&
            "humanName" in a &&
            a.relayConfirmed === true &&
            presentations?.[i]?.self === false))
      ) {
        collaboratorIndex = i;
      }
    }
    if (!actorKind && automationIndex >= 0) {
      actorKind = "automation";
      primaryIndex = automationIndex;
    } else if (!actorKind && collaboratorIndex >= 0) {
      actorKind = "collaborator";
      primaryIndex = collaboratorIndex;
    }
  } else if (moment.agentAuthorName !== undefined) actorKind = "agent";
  else if (moment.automationAuthor !== undefined) actorKind = "automation";
  else if (moment.namedAuthor || moment.linkAuthor || moment.publicAuthor)
    actorKind = "collaborator";

  if (!actorKind) return null;
  const presentation = presentations?.[primaryIndex] ?? neutralPresentation;
  const rawHue =
    actorKind === "automation"
      ? null
      : hueFor(presentation, actorKind === "agent" ? "agent" : "human");
  return {
    actorKind,
    authorName: engineMomentAuthorName(moment) ?? engineOriginLabel(moment.origin),
    hue: rawHue === null || rawHue === "blue" ? null : rawHue,
  };
}

export function selectLatestExternalMoment(
  moments: readonly EngineMomentRecord[],
  options?: { receivedShare?: boolean },
): EngineMomentRecord | null {
  for (const moment of moments) {
    if (moment.operation === "rename") continue;
    return classifyMomentActor(moment, options) ? moment : null;
  }
  return null;
}

export const normalizeBlockAnchor = (text: string) => text.replace(/\s+/g, "");

function collectBlockText(node: JSONContent, lines: string[], raw: string[]): void {
  const append = (s: string) => {
    if (lines.length === 0) lines.push(s);
    else lines[lines.length - 1] += s;
  };
  if (node.type === "text") {
    const text = node.text ?? "";
    if (text) raw.push(text);
    return append(text);
  }
  if (node.type === "hardBreak") return void lines.push("");
  if (node.type === "image")
    return append(
      `[${typeof node.attrs?.alt === "string" && node.attrs.alt ? node.attrs.alt : "Image"}]`,
    );
  const children = node.content;
  if (!children?.length) return;
  const container = node.type !== undefined && CONTAINER_NODES.has(node.type);
  for (let i = 0; i < children.length; i += 1) {
    if (i > 0 && container) {
      if (node.type === "tableRow") append(" | ");
      else lines.push("");
    }
    collectBlockText(children[i]!, lines, raw);
  }
}

function parseTopLevelBlocks(body: string) {
  if (!body.trim()) return [];
  const doc = readingLinkSpelling(true, () =>
    parseRichdocMarkdown(body, undefined, undefined, true, true),
  );
  return (doc.content ?? []).map((node) => {
    const lines: string[] = [];
    const raw: string[] = [];
    collectBlockText(node, lines, raw);
    const text = lines.join("\n");
    const type = node.type ?? "paragraph";
    return {
      type,
      key: `${type}\0${JSON.stringify(node)}`,
      text,
      anchor: normalizeBlockAnchor(raw.join("")),
    };
  });
}

type BlockOp =
  | { kind: "equal"; beforeIndex: number; afterIndex: number }
  | { kind: "removed"; beforeIndex: number }
  | { kind: "added"; afterIndex: number };

function diffBlocks(before: readonly string[], after: readonly string[]): BlockOp[] | null {
  let pre = 0;
  while (pre < before.length && pre < after.length && before[pre] === after[pre]) pre += 1;
  let suf = 0;
  while (
    suf + pre < before.length &&
    suf + pre < after.length &&
    before[before.length - 1 - suf] === after[after.length - 1 - suf]
  )
    suf += 1;

  const ops: BlockOp[] = [];
  for (let i = 0; i < pre; i += 1) ops.push({ kind: "equal", beforeIndex: i, afterIndex: i });
  const midB = before.slice(pre, before.length - suf);
  const midA = after.slice(pre, after.length - suf);
  const cells = (midB.length + 1) * (midA.length + 1);
  if (midB.length > 0 && midA.length > 0 && cells > BLOCK_LCS_CELL_LIMIT) return null;

  if (midB.length === 0) {
    for (let j = 0; j < midA.length; j += 1) ops.push({ kind: "added", afterIndex: pre + j });
  } else if (midA.length === 0) {
    for (let i = 0; i < midB.length; i += 1) ops.push({ kind: "removed", beforeIndex: pre + i });
  } else {
    const cols = midA.length + 1;
    const dp = new Uint32Array(cells);
    for (let i = midB.length - 1; i >= 0; i -= 1) {
      for (let j = midA.length - 1; j >= 0; j -= 1) {
        dp[i * cols + j] =
          midB[i] === midA[j]
            ? dp[(i + 1) * cols + (j + 1)]! + 1
            : Math.max(dp[(i + 1) * cols + j]!, dp[i * cols + (j + 1)]!);
      }
    }
    let i = 0,
      j = 0;
    while (i < midB.length && j < midA.length) {
      if (midB[i] === midA[j])
        ops.push({ kind: "equal", beforeIndex: pre + i++, afterIndex: pre + j++ });
      else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!)
        ops.push({ kind: "removed", beforeIndex: pre + i++ });
      else ops.push({ kind: "added", afterIndex: pre + j++ });
    }
    while (i < midB.length) ops.push({ kind: "removed", beforeIndex: pre + i++ });
    while (j < midA.length) ops.push({ kind: "added", afterIndex: pre + j++ });
  }

  for (let k = 0; k < suf; k += 1)
    ops.push({
      kind: "equal",
      beforeIndex: before.length - suf + k,
      afterIndex: after.length - suf + k,
    });
  return ops;
}

export function computeBlockChangeMarks(
  path: string,
  beforeText: string | null,
  afterText: string | null,
  moment: EngineMomentRecord,
  options?: { receivedShare?: boolean },
): BlockChangeMark[] {
  if (beforeText === null || afterText === null) return [];
  const actor = classifyMomentActor(moment, options);
  if (!actor) return [];
  const { before, after } = momentProperties(path, beforeText, afterText);
  if ((before.body ?? "") === (after.body ?? "")) return [];

  const beforeBlocks = parseTopLevelBlocks(before.body ?? "");
  const afterBlocks = parseTopLevelBlocks(after.body ?? "");
  if (afterBlocks.length === 0) return [];
  const ops = diffBlocks(
    beforeBlocks.map((b) => b.key),
    afterBlocks.map((b) => b.key),
  );
  if (!ops) return [];

  const marks: BlockChangeMark[] = [];
  for (let cursor = 0; cursor < ops.length;) {
    if (ops[cursor]!.kind === "equal") {
      cursor += 1;
      continue;
    }
    const removed: number[] = [];
    const added: number[] = [];
    while (cursor < ops.length && ops[cursor]!.kind !== "equal") {
      const op = ops[cursor++]!;
      if (op.kind === "removed") removed.push(op.beforeIndex);
      else if (op.kind === "added") added.push(op.afterIndex);
    }
    if (added.length === 0) continue;
    for (let i = 0; i < added.length; i += 1) {
      const afterIndex = added[i]!;
      const afterBlock = afterBlocks[afterIndex]!;
      const paired = removed[i];
      const kind: ChangeMarkKind = paired !== undefined ? "modified" : "added";
      const beforeCombined =
        kind === "added"
          ? ""
          : removed.length > added.length && i === added.length - 1
            ? removed
                .slice(i)
                .map((idx) => beforeBlocks[idx]!.text)
                .join("\n")
            : beforeBlocks[paired!]!.text;
      marks.push({
        id: `${moment.id}:${afterIndex}`,
        afterIndex,
        afterBlockCount: afterBlocks.length,
        textAnchor: afterBlock.anchor,
        nodeType: afterBlock.type,
        kind,
        beforeText: beforeCombined,
        afterText: afterBlock.text,
        moment,
        ...actor,
      });
    }
  }
  return marks;
}

export function resolveLiveBlockPositions(
  doc: ProseMirrorNode,
  marks: readonly BlockChangeMark[],
): ResolvedBlockChangeMark[] {
  if (marks.length === 0 || doc.childCount === 0) return [];
  const live: Array<{ pos: number; node: ProseMirrorNode; anchor: string }> = [];
  for (let i = 0, offset = 0; i < doc.childCount; i += 1) {
    const child = doc.child(i);
    live.push({
      pos: offset,
      node: child,
      anchor: normalizeBlockAnchor(child.textContent),
    });
    offset += child.nodeSize;
  }
  const claimed = new Set<number>();
  let unclaimedByAnchor: Map<string, Set<number>> | undefined;
  const resolved: ResolvedBlockChangeMark[] = [];
  for (const mark of marks) {
    if (live.length === mark.afterBlockCount) {
      const candidate = live[mark.afterIndex]!;
      if (
        !claimed.has(mark.afterIndex) &&
        candidate.node.type.name === mark.nodeType &&
        candidate.anchor === mark.textAnchor
      ) {
        claimed.add(mark.afterIndex);
        unclaimedByAnchor?.get(`${mark.nodeType}\0${mark.textAnchor}`)?.delete(mark.afterIndex);
        resolved.push({ mark, pos: candidate.pos, node: candidate.node });
        continue;
      }
    }
    if (!mark.textAnchor) continue;
    // Index only on fallback. A later direct claim can make a duplicate unique.
    if (!unclaimedByAnchor) {
      unclaimedByAnchor = new Map();
      for (let i = 0; i < live.length; i += 1) {
        const { node, anchor } = live[i]!;
        if (!anchor || claimed.has(i)) continue;
        const key = `${node.type.name}\0${anchor}`;
        const matches = unclaimedByAnchor.get(key);
        if (matches) matches.add(i);
        else unclaimedByAnchor.set(key, new Set([i]));
      }
    }
    const matches = unclaimedByAnchor.get(`${mark.nodeType}\0${mark.textAnchor}`);
    if (matches?.size !== 1) continue;
    const [match] = matches;
    matches.delete(match);
    claimed.add(match);
    const { pos, node } = live[match]!;
    resolved.push({ mark, pos, node });
  }
  return resolved;
}
