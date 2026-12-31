import { leadingFrontmatter } from "@dohc/ydoc-projection/frontmatter";
import type { Emphasis, Heading, Nodes, Strong } from "mdast";
import type { ReactNode } from "react";
import type { Passage, TakePart } from "./canvasTakeDiff";
import { maxTakeParseLength, takeMarkdown } from "./canvasTakeLinks";

// Read only a small set of prose styles. Unsupported syntax, including every
// link, image, HTML tag and code block, stays literal text. A style spanning
// multiple lines could cross a choice boundary, so keep its spelling too.
function styled(node: Nodes): node is Heading | Strong | Emphasis {
  return (
    (node.type === "heading" || node.type === "strong" || node.type === "emphasis") &&
    node.children.length > 0 &&
    node.position?.start.line === node.position?.end.line
  );
}

function draw(passage: Passage, offset: number, styles: Nodes[]) {
  const { text, marks = [] } = passage;
  let word = 0;
  let plain = "";
  // Every offset, including the word highlights from History, is in the
  // original Markdown. Never round-trip a character through the parser.
  function render(from: number, to: number, nodes: Nodes[]) {
    const result: ReactNode[] = [];
    let at = from;
    function literal(end: number) {
      plain += text.slice(at, end);
      while (word < marks.length) {
        const [left, right] = marks[word]!;
        if (left >= end) break;
        if (right > at && at < end) {
          if (left > at) result.push(text.slice(at, left));
          result.push(
            <mark key={"m" + at}>{text.slice(Math.max(left, at), Math.min(right, end))}</mark>,
          );
          at = Math.min(right, end);
        }
        if (right > end) break;
        word++;
      }
      result.push(text.slice(at, end));
    }
    for (const node of nodes) {
      if (!styled(node)) continue;
      const start = node.position!.start.offset! - offset;
      literal(start);
      const content = render(
        node.children[0]!.position!.start.offset! - offset,
        node.children.at(-1)!.position!.end.offset! - offset,
        node.children,
      );
      if (node.type === "heading")
        result.push(
          <span className="cv-take-heading" data-depth={node.depth} key={start}>
            {content}
          </span>,
        );
      else if (node.type === "strong") result.push(<strong key={start}>{content}</strong>);
      else result.push(<em key={start}>{content}</em>);
      at = node.position!.end.offset! - offset;
    }
    literal(to);
    return result;
  }
  const content = render(0, text.length, styles);
  return { plain, content };
}

export function Marked(passage: Passage) {
  if (!passage.text) return <em className="cv-take-empty">Nothing here</em>;
  if (!passage.text.trim()) return <em className="cv-take-empty">Blank space</em>;
  return passage.marks?.length ? draw(passage, 0, []).content : passage.text;
}

// Parse complete sheets, never isolated diff fragments (which could be the
// middle of a fenced example). Preview is its own sheet after mixing.
export function readProse(passages: Passage[]) {
  const view = new Map<Passage, ReturnType<typeof draw>>();
  if (passages.reduce((size, passage) => size + passage.text.length, 0) > maxTakeParseLength)
    return view;
  const text = passages.map((passage) => passage.text).join("");
  if (!/[#*_]/.test(text)) return view;
  try {
    const header = leadingFrontmatter(text)?.text.length ?? 0;
    const tree = takeMarkdown.parse(text.slice(header));
    const styles: Nodes[] = [];
    for (const block of tree.children) {
      if (styled(block)) styles.push(block);
      else if (block.type === "paragraph") styles.push(...block.children.filter(styled));
    }
    let offset = -header;
    let next = 0;
    for (const passage of passages) {
      const start = next;
      const end = offset + passage.text.length;
      while (next < styles.length && styles[next]!.position!.start.offset! < end) next++;
      if (next > start) view.set(passage, draw(passage, offset, styles.slice(start, next)));
      offset = end;
    }
  } catch {
    view.clear();
  }
  return view;
}

export function compareProse(parts: TakePart[]) {
  const a = readProse(parts.map((part) => part.A));
  const b = readProse(parts.map((part) => part.B));
  for (const part of parts) {
    if (part.change === null) continue;
    const left = a.get(part.A)?.plain ?? part.A.text;
    const right = b.get(part.B)?.plain ?? part.B.text;
    // Two different Markdown spellings can paint the same words. Show
    // both exact spellings in this row even in reading mode.
    if (left.trim() === right.trim()) {
      a.delete(part.A);
      b.delete(part.B);
    }
  }
  return new Map([...a, ...b]);
}
