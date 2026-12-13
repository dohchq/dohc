import { Fragment, type ReactNode } from "react";

// Lightweight pixel-identical preview of Markdown pages rendered with the same
// `.dohc-notion-editor` DOM and classes as MarkdownEditor. Used for instant
// build-time SSR and initial hydration before TipTap/ProseMirror loads on
// demand when the visitor clicks into the document body to edit.

export type DemoPreviewKnownFile = { path: string; title: string };

const WIKILINK_RE = /\[\[([^[\]|#\n]+)(?:#([^[\]|#\n]*))?(?:\|([^[\]\n]+))?\]\]/;
const INLINE_TOKEN_RE =
  /(\[\[[^[\]\n]+\]\]|\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\))/g;

function normalizeKey(value: string): string {
  return value.trim().replace(/\.md$/i, "").toLowerCase();
}

function resolveKnownFile(
  knownFiles: readonly DemoPreviewKnownFile[],
  target: string,
): DemoPreviewKnownFile | undefined {
  const key = normalizeKey(target);
  return (
    knownFiles.find((file) => normalizeKey(file.path) === key) ??
    knownFiles.find((file) => normalizeKey(file.path.split("/").pop() ?? file.path) === key) ??
    knownFiles.find((file) => normalizeKey(file.title) === key)
  );
}

/** Toggles the Nth task checkbox (`- [ ]` / `- [x]`) in a Markdown body. */
export function toggleTaskItemInMarkdown(
  body: string,
  taskIndex: number,
  checked: boolean,
): string {
  let seen = 0;
  let inFence = false;
  return body
    .split("\n")
    .map((line) => {
      if (/^\s*(?:```|~~~)/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      const match = /^(\s*[-*+]\s+\[)([ xX])(\]\s.*)$/.exec(line);
      if (!match) return line;
      const current = seen++;
      if (current !== taskIndex) return line;
      return `${match[1]}${checked ? "x" : " "}${match[3]}`;
    })
    .join("\n");
}

function renderInline(
  text: string,
  knownFiles: readonly DemoPreviewKnownFile[],
  onOpenWikilink?: (target: string) => void,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;
  for (const match of text.matchAll(INLINE_TOKEN_RE)) {
    const start = match.index ?? 0;
    if (start > lastIndex) nodes.push(text.slice(lastIndex, start));
    const token = match[0];
    if (token.startsWith("[[")) {
      const parsed = WIKILINK_RE.exec(token);
      const target = parsed?.[1]?.trim() ?? "";
      const alias = parsed?.[3]?.trim();
      const resolved = resolveKnownFile(knownFiles, target);
      const display = alias || resolved?.title || target;
      nodes.push(
        <span
          key={key++}
          className={`dohc-wikilink-pill${resolved ? "" : " dohc-wikilink-pill--broken"}`}
          data-wikilink-target={target}
          role="link"
          tabIndex={0}
          onClick={(event) => {
            event.stopPropagation();
            onOpenWikilink?.(target);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              event.stopPropagation();
              onOpenWikilink?.(target);
            }
          }}
        >
          <span className="dohc-wikilink-pill__icon" aria-hidden="true">
            <svg
              viewBox="0 0 24 24"
              width="11"
              height="11"
              stroke="currentColor"
              strokeWidth="2.4"
              fill="none"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M7 17 17 7" />
              <path d="M7 7h10v10" />
            </svg>
          </span>
          <span className="dohc-wikilink-pill__label">{display}</span>
        </span>,
      );
    } else if (token.startsWith("**")) {
      nodes.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("*")) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else if (token.startsWith("`")) {
      nodes.push(<code key={key++}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith("[")) {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (link) {
        const href = link[2]!;
        const safeHref = /^(?:https?:|mailto:|#)/i.test(href) ? href : undefined;
        nodes.push(
          <a key={key++} href={safeHref} rel="noopener noreferrer" target="_blank">
            {link[1]}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    }
    lastIndex = start + token.length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

export function DemoMarkdownPreview(props: {
  value: string;
  knownFiles: readonly DemoPreviewKnownFile[];
  onOpenWikilink?: (target: string) => void;
  onToggleTask?: (taskIndex: number, checked: boolean) => void;
  onActivateEditor?: (clientPoint?: { x: number; y: number }) => void;
  onPreloadEditor?: () => void;
}) {
  const lines = props.value.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let taskIndex = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = /^(`{3,}|~{3,})(.*)$/.exec(line.trim());
    if (fence) {
      const mark = fence[1]![0]!;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith(mark.repeat(3))) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <pre key={blockKey++}>
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(line.trim())) {
      blocks.push(<hr key={blockKey++} />);
      i += 1;
      continue;
    }

    // Heading
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const content = renderInline(heading[2]!, props.knownFiles, props.onOpenWikilink);
      const Tag = `h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      blocks.push(<Tag key={blockKey++}>{content}</Tag>);
      i += 1;
      continue;
    }

    // Task list
    if (/^\s*[-*+]\s+\[[ xX]\]\s/.test(line)) {
      const items: ReactNode[] = [];
      while (i < lines.length) {
        const task = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(lines[i]!);
        if (!task) break;
        const checked = task[1]!.toLowerCase() === "x";
        const label = task[2]!;
        const index = taskIndex++;
        const plainLabel = label.replace(
          /\[\[([^[\]|]+)(?:\|([^[\]]+))?\]\]/g,
          (_, t, a) => a || t,
        );
        items.push(
          <li key={index} data-type="taskItem" data-checked={String(checked)}>
            <label
              onClick={(event) => event.stopPropagation()}
              onPointerDown={(event) => event.stopPropagation()}
            >
              <input
                type="checkbox"
                checked={checked}
                data-demo-task-index={index}
                aria-label={`Task item checkbox for ${plainLabel}`}
                onChange={(event) => props.onToggleTask?.(index, event.currentTarget.checked)}
              />
              <span />
            </label>
            <div>
              <p>{renderInline(label, props.knownFiles, props.onOpenWikilink)}</p>
            </div>
          </li>,
        );
        i += 1;
      }
      blocks.push(
        <ul key={blockKey++} data-type="taskList">
          {items}
        </ul>,
      );
      continue;
    }

    // Bullet list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (i < lines.length) {
        const item = /^\s*[-*+]\s+(.*)$/.exec(lines[i]!);
        if (!item || /^\[[ xX]\]\s/.test(item[1]!)) break;
        items.push(
          <li key={items.length}>
            <p>{renderInline(item[1]!, props.knownFiles, props.onOpenWikilink)}</p>
          </li>,
        );
        i += 1;
      }
      blocks.push(<ul key={blockKey++}>{items}</ul>);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (i < lines.length) {
        const item = /^\s*\d+\.\s+(.*)$/.exec(lines[i]!);
        if (!item) break;
        items.push(
          <li key={items.length}>
            <p>{renderInline(item[1]!, props.knownFiles, props.onOpenWikilink)}</p>
          </li>,
        );
        i += 1;
      }
      blocks.push(<ol key={blockKey++}>{items}</ol>);
      continue;
    }

    // Callout or blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^>\s?/, ""));
        i += 1;
      }
      const callout = /^\[!(\w+)\]\s*(.*)$/.exec(quoteLines[0] ?? "");
      if (callout) {
        const kind = callout[1]!.toLowerCase();
        const title = callout[2]?.trim() || kind[0]!.toUpperCase() + kind.slice(1);
        const bodyLines = quoteLines.slice(1);
        blocks.push(
          <div key={blockKey++} className="dohc-callout" data-callout={kind}>
            <div className="dohc-callout-title">{title}</div>
            <div className="dohc-callout-content">
              {bodyLines.map((text, idx) => (
                <p key={idx}>{renderInline(text, props.knownFiles, props.onOpenWikilink)}</p>
              ))}
            </div>
          </div>,
        );
      } else {
        blocks.push(
          <blockquote key={blockKey++}>
            {quoteLines.map((text, idx) => (
              <p key={idx}>{renderInline(text, props.knownFiles, props.onOpenWikilink)}</p>
            ))}
          </blockquote>,
        );
      }
      continue;
    }

    // Pipe table
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)+\s*\|?\s*$/.test(lines[i + 1]!)
    ) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) {
        rows.push(splitTableRow(lines[i]!));
        i += 1;
      }
      blocks.push(
        <div key={blockKey++} className="tableWrapper">
          <table>
            <thead>
              <tr>
                {headers.map((cell, idx) => (
                  <th key={idx}>
                    <p>{renderInline(cell, props.knownFiles, props.onOpenWikilink)}</p>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {row.map((cell, cIdx) => (
                    <td key={cIdx}>
                      <p>{renderInline(cell, props.knownFiles, props.onOpenWikilink)}</p>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !/^(?:#{1,6}\s|>\s?|\s*[-*+]\s|\s*\d+\.\s|```|~~~|---+$|\*\*\*+$|___+$)/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push(
      <p key={blockKey++}>
        {paraLines.map((part, idx) => (
          <Fragment key={idx}>
            {idx > 0 ? " " : null}
            {renderInline(part, props.knownFiles, props.onOpenWikilink)}
          </Fragment>
        ))}
      </p>,
    );
  }

  return (
    <div
      className="dohc-tiptap-editor"
      data-demo-preview="true"
      onPointerEnter={props.onPreloadEditor}
      onClick={(event) => {
        const target = event.target as HTMLElement | null;
        if (target?.closest("input, label, a, [data-wikilink-target]")) return;
        props.onActivateEditor?.({ x: event.clientX, y: event.clientY });
      }}
    >
      <div className="dohc-editor-surface">
        <div className="dohc-editor-content">
          <div className="dohc-notion-editor ProseMirror">{blocks}</div>
        </div>
      </div>
    </div>
  );
}
