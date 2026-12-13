import { Fragment, type ReactNode } from "react";
import {
  isWorkspaceRelativeSrc,
  joinWorkspacePath,
} from "../../desktop/src/renderer/editor/imageSrc";
import type { DemoEditorFocusTarget } from "./demoEarlyCapture";

// Lightweight pixel-identical preview of Markdown pages rendered with the same
// `.dohc-notion-editor` DOM and classes as MarkdownEditor. Used for instant
// build-time SSR and initial hydration before TipTap/ProseMirror loads on
// demand when the visitor clicks into the document body to edit.

export type DemoPreviewKnownFile = { path: string; title: string };

const WIKILINK_RE = /\[\[([^[\]|#\n]+)(?:#([^[\]|#\n]*))?(?:\|([^[\]\n]+))?\]\]/;
const INLINE_TOKEN_RE =
  /(!\[[^\]\n]*\]\([^)\n]+\)|\[\[[^[\]\n]+\]\]|\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\))/g;

const CALLOUT_ICONS: Record<string, ReactNode> = {
  note: (
    <>
      <path d="M15.5 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3Z" />
      <path d="M15 3v5.5a1 1 0 0 0 1 1H21" />
    </>
  ),
  tip: (
    <>
      <path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5" />
      <path d="M9 18h6" />
      <path d="M10 22h4" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </>
  ),
  warning: (
    <>
      <path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3Z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </>
  ),
  danger: (
    <>
      <path d="M2.6 16.7A2 2 0 0 1 2 15.3V8.7a2 2 0 0 1 .6-1.4l4.7-4.7A2 2 0 0 1 8.7 2h6.6a2 2 0 0 1 1.4.6l4.7 4.7a2 2 0 0 1 .6 1.4v6.6a2 2 0 0 1-.6 1.4l-4.7 4.7a2 2 0 0 1-1.4.6H8.7a2 2 0 0 1-1.4-.6z" />
      <path d="M12 8v4" />
      <path d="M12 16h.01" />
    </>
  ),
  quote: (
    <>
      <path d="M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v1a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z" />
      <path d="M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v1a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z" />
    </>
  ),
};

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

/**
 * Toggles the Nth task checkbox (`- [ ]` / `- [x]`) in a Markdown body.
 * When `expectedText` is supplied (for replaying an early SSR click), only
 * applies if that task line still has the same label the visitor saw.
 */
export function toggleTaskItemInMarkdown(
  body: string,
  taskIndex: number,
  checked: boolean,
  expectedText?: string,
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
      const match = /^(\s*[-*+]\s+\[)([ xX])(\]\s+)(.*)$/.exec(line);
      if (!match) return line;
      const current = seen++;
      if (current !== taskIndex) return line;
      if (expectedText !== undefined && match[4] !== expectedText) return line;
      return `${match[1]}${checked ? "x" : " "}${match[3]}${match[4]}`;
    })
    .join("\n");
}

type InlineContext = {
  knownFiles: readonly DemoPreviewKnownFile[];
  docPath: string;
  resolveWorkspaceAssetUrl?: (workspacePath: string) => string | null;
  assetsHydrated: boolean;
  onOpenWikilink?: (target: string) => void;
};

function renderPreviewImage(
  key: number,
  alt: string,
  rawSrc: string,
  ctx: InlineContext,
): ReactNode {
  const src = rawSrc.trim().replace(/^<|>$/g, "");
  if (!src) {
    return (
      <span key={key} className="dohc-editor-image">
        <span className="dohc-editor-image-missing">
          <span>This image has no path</span>
        </span>
      </span>
    );
  }
  if (isWorkspaceRelativeSrc(src)) {
    const workspacePath = joinWorkspacePath(ctx.docPath, src);
    if (!workspacePath || workspacePath === ".." || workspacePath.startsWith("../")) {
      return (
        <span key={key} className="dohc-editor-image">
          <span className="dohc-editor-image-missing">
            <span>This image is outside the workspace</span>
            <span className="dohc-editor-image-path">{src}</span>
          </span>
        </span>
      );
    }
    const resolved = ctx.resolveWorkspaceAssetUrl?.(workspacePath) ?? null;
    if (resolved) {
      return (
        <span key={key} className="dohc-editor-image">
          <img src={resolved} alt={alt} />
        </span>
      );
    }
    if (!ctx.assetsHydrated) {
      return (
        <span key={key} className="dohc-editor-image" data-demo-image-pending={workspacePath} />
      );
    }
    return (
      <span key={key} className="dohc-editor-image">
        <span className="dohc-editor-image-missing">
          <span>dohc could not load this image</span>
          <span className="dohc-editor-image-path">{src}</span>
        </span>
      </span>
    );
  }
  const safeExternal = /^(?:https?:|blob:|data:image\/)/i.test(src) ? src : null;
  if (!safeExternal) {
    return (
      <span key={key} className="dohc-editor-image">
        <span className="dohc-editor-image-missing">
          <span>dohc could not load this image</span>
          <span className="dohc-editor-image-path">{src}</span>
        </span>
      </span>
    );
  }
  return (
    <span key={key} className="dohc-editor-image">
      <img src={safeExternal} alt={alt} />
    </span>
  );
}

function renderInline(text: string, ctx: InlineContext): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;
  for (const match of text.matchAll(INLINE_TOKEN_RE)) {
    const start = match.index ?? 0;
    if (start > lastIndex) nodes.push(text.slice(lastIndex, start));
    const token = match[0];
    if (token.startsWith("![")) {
      const image = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(token);
      if (image) {
        // Strip optional Markdown image title (`path "title"`).
        const srcOnly = image[2]!.trim().replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "");
        nodes.push(renderPreviewImage(key++, image[1]!, srcOnly, ctx));
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith("[[")) {
      const parsed = WIKILINK_RE.exec(token);
      const target = parsed?.[1]?.trim() ?? "";
      const alias = parsed?.[3]?.trim();
      const resolved = resolveKnownFile(ctx.knownFiles, target);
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
            ctx.onOpenWikilink?.(target);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              event.stopPropagation();
              ctx.onOpenWikilink?.(target);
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
  docPath?: string;
  knownFiles: readonly DemoPreviewKnownFile[];
  resolveWorkspaceAssetUrl?: (workspacePath: string) => string | null;
  assetsHydrated?: boolean;
  onOpenWikilink?: (target: string) => void;
  onToggleTask?: (taskIndex: number, checked: boolean) => void;
  onActivateEditor?: (target?: DemoEditorFocusTarget) => void;
  onPreloadEditor?: () => void;
}) {
  const ctx: InlineContext = {
    knownFiles: props.knownFiles,
    docPath: props.docPath ?? "",
    resolveWorkspaceAssetUrl: props.resolveWorkspaceAssetUrl,
    assetsHydrated: props.assetsHydrated ?? true,
    onOpenWikilink: props.onOpenWikilink,
  };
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

    // Heading (handles empty `# ` lines cleanly as well as titled headings)
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const content = renderInline(heading[2]!, ctx);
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
                data-demo-task-text={label}
                aria-label={`Task item checkbox for ${plainLabel}`}
                onChange={(event) => props.onToggleTask?.(index, event.currentTarget.checked)}
              />
              <span />
            </label>
            <div>
              <p>{renderInline(label, ctx)}</p>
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
            <p>{renderInline(item[1]!, ctx)}</p>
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
            <p>{renderInline(item[1]!, ctx)}</p>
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
        const iconPaths = CALLOUT_ICONS[kind] ?? CALLOUT_ICONS.note;
        blocks.push(
          <div key={blockKey++} className="dohc-callout" data-callout-type={kind}>
            <div className="dohc-callout-body">
              <div className="dohc-callout-header">
                <span className="dohc-callout-icon" aria-hidden="true">
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="dohc-callout-icon-svg"
                  >
                    {iconPaths}
                  </svg>
                </span>
                <span className="font-semibold text-[0.95em] text-ink">{title}</span>
              </div>
              {bodyLines.map((text, idx) => (
                <p key={idx}>{renderInline(text, ctx)}</p>
              ))}
            </div>
          </div>,
        );
      } else {
        blocks.push(
          <blockquote key={blockKey++}>
            {quoteLines.map((text, idx) => (
              <p key={idx}>{renderInline(text, ctx)}</p>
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
                    <p>{renderInline(cell, ctx)}</p>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {row.map((cell, cIdx) => (
                    <td key={cIdx}>
                      <p>{renderInline(cell, ctx)}</p>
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

    // Paragraph (always advance at least one line so malformed markers can never stall).
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !/^(?:#{1,6}\s|>\s?|\s*[-*+]\s|\s*\d+\.\s|```|~~~|---+$|\*\*\*+$|___+$)/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    if (paraLines.length === 0) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push(
      <p key={blockKey++}>
        {paraLines.map((part, idx) => (
          <Fragment key={idx}>
            {idx > 0 ? " " : null}
            {renderInline(part, ctx)}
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
        const pane = event.currentTarget.closest<HTMLElement>("[data-dohc-doc-pane]");
        const point =
          event.clientX !== 0 || event.clientY !== 0
            ? {
                x: event.clientX,
                y: event.clientY,
                scrollY: typeof window !== "undefined" ? window.scrollY : 0,
                paneScrollTop: pane?.scrollTop ?? 0,
              }
            : "end";
        props.onActivateEditor?.(point);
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
