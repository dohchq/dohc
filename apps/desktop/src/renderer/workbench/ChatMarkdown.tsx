import { Code, Eye, Globe, Play } from "lucide-react";
import {
  createContext,
  memo,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import type { Nodes as HastNodes, Root as HastRoot } from "hast";
import { toJsxRuntime, type Components, type ExtraProps } from "hast-util-to-jsx-runtime";
import { scanChatLinks, type MentionCandidate } from "@dohc/workspace-contracts/chat-mentions";
import { fileDisplayName, fileKindForPath } from "@dohc/workspace-contracts/kinds";
import type { ChatAttachmentRecord } from "../../ipc/bridgeContract";
import { activateReadOnlyLinkHref } from "../linkActivation";
import { highlightCodeTree, type HighlightHastNode } from "../editor/codeHighlight";
import { normalizeLanguage } from "../editor/pmHelpers";
import { stripMarkdown } from "../markdown/stripMarkdown";
import { assetUrl } from "../editor/imageSrc";
import { basenameOf, isHtmlPath } from "../path";
import { SandboxedVisualFrame, type VisualSource } from "../SandboxedVisualFrame";
import { SecondaryButton } from "../ui/controls";
import { CopyButton } from "../ui/CopyButton";
import { SegmentedControl, type SegmentedOption } from "../ui/SegmentedControl";
import { useShownWorkspaceId } from "../workspace/workspaceSession";
import { Ref } from "../ui/Ref";
import { WorkRef } from "./workReferences";
import {
  chatChips,
  chatMarkdownWeight,
  fitsMainThread,
  parseChatMarkdown,
  SAFE_HREF,
  withinChatMarkdownLimits,
  type Chip,
} from "./chatMarkdownParse";
import { parseChatInWorker } from "./chatMarkdownWorker";

interface ChatTextScope {
  chips: readonly Chip[];
  testId?: string;
  onOpenPath?: (path: string, headingAnchor?: string) => void;
  // A clipped peek draws previews as their code and leaves out file previews.
  suppressVisuals?: boolean;
}

const ChatTextContext = createContext<ChatTextScope>({ chips: [] });
// Inside a link, nothing else may be a link or a button, so it has one target.
const InLink = createContext(false);

function ChipView(props: { index: number; children?: ReactNode }) {
  const scope = useContext(ChatTextContext);
  const inLink = useContext(InLink);
  const chip = scope.chips[props.index];
  if (!chip) return <span>{props.children}</span>;
  if (chip.kind === "mention") {
    return (
      <span
        data-testid={scope.testId ? `${scope.testId}-mention` : undefined}
        data-mention-kind={chip.mentionKind}
        className="rounded bg-accent/15 px-1 font-medium text-accent"
      >
        {props.children}
      </span>
    );
  }
  if (chip.kind === "work")
    return <WorkRef reference={chip.reference} interactive={!inLink} testId={scope.testId} />;
  const onOpenPath = inLink ? undefined : scope.onOpenPath;
  const onOpen = onOpenPath
    ? () => onOpenPath(chip.target.path, chip.target.headingAnchor)
    : undefined;
  const ref = (
    <Ref
      path={chip.path}
      heading={chip.heading}
      testId={scope.testId ? `${scope.testId}-file-mention` : undefined}
      onOpen={onOpen}
    />
  );
  return !chip.heading && fileKindForPath(chip.target.path).displayKind === "image" ? (
    <ChatImage path={chip.target.path} onOpen={onOpen} testId={scope.testId} fallback={ref} />
  ) : (
    ref
  );
}

function ChatImage(props: {
  path: string;
  onOpen?: () => void;
  testId?: string;
  fallback: ReactNode;
}) {
  const workspaceId = useShownWorkspaceId();
  const [failed, setFailed] = useState<string | null>(null);
  const src = workspaceId ? assetUrl(workspaceId, props.path) : null;
  if (!src || failed === src) return props.fallback;
  const name = basenameOf(props.path);
  const picture = (
    <img
      src={src}
      alt={name}
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailed(src)}
      className="max-h-full max-w-full rounded-md border border-line object-contain"
    />
  );
  const frame = "my-1 flex h-48 max-w-full items-start";
  return props.onOpen ? (
    <button
      type="button"
      title={props.path}
      aria-label={`Open ${name}`}
      data-testid={props.testId ? `${props.testId}-image` : undefined}
      onClick={props.onOpen}
      className={`${frame} cursor-zoom-in`}
    >
      {picture}
    </button>
  ) : (
    <span
      title={props.path}
      data-testid={props.testId ? `${props.testId}-image` : undefined}
      className={frame}
    >
      {picture}
    </span>
  );
}

function ChipSpan(props: { children?: ReactNode } & ExtraProps) {
  const index = props.node?.properties.dataChatChip;
  return <ChipView index={index === undefined ? -1 : Number(index)}>{props.children}</ChipView>;
}

// Outside links open the way a read-only document's do. Anything else, such
// as a relative path or a scheme dohc does not open, reads as plain text.
function ChatLink(props: { href?: string; children?: ReactNode }) {
  const inLink = useContext(InLink);
  const href = props.href?.trim();
  if (inLink || !href || !SAFE_HREF.test(href)) return <>{props.children}</>;
  const activate = (event: MouseEvent<HTMLAnchorElement> | KeyboardEvent<HTMLAnchorElement>) =>
    activateReadOnlyLinkHref(href, event);
  return (
    <a
      href={href}
      title={href}
      onClick={activate}
      onAuxClick={(event) => {
        if (event.button === 1) activate(event);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") activate(event);
      }}
      className="cursor-pointer text-accent underline decoration-accent/60 underline-offset-2 hover:decoration-accent"
    >
      <InLink value={true}>{props.children}</InLink>
    </a>
  );
}

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: { className?: unknown };
  children?: HastNode[];
};
function hastText(node: HastNode | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(hastText).join("");
}

const CODE_HIGHLIGHT_ALIASES: Readonly<Record<string, string>> = {
  ts: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  yml: "yaml",
  rs: "rust",
  md: "markdown",
  xml: "html",
};

const MAX_CHAT_HIGHLIGHT_CHARS = 20_000;

function codeBlockLanguage(node: HastNode | undefined): string {
  const codeNode = node?.children?.find(
    (child) => child.type === "element" && child.tagName === "code",
  );
  const classNames = codeNode?.properties?.className;
  if (!Array.isArray(classNames)) return "";
  for (const name of classNames) {
    if (typeof name === "string" && name.startsWith("language-")) {
      return name.slice("language-".length).trim();
    }
  }
  return "";
}

function highlightClassName(node: HighlightHastNode): string | null {
  const className = node.properties?.className;
  if (!Array.isArray(className) || className.length === 0) return null;
  const names = className.filter((name): name is string => typeof name === "string");
  return names.length > 0 ? names.join(" ") : null;
}

function renderHighlightNodes(nodes: readonly HighlightHastNode[], prefix: string): ReactNode[] {
  return nodes.map((node, index) => {
    if (node.type === "text") return node.value ?? "";
    const key = `${prefix}-${index}`;
    const children = renderHighlightNodes(node.children ?? [], key);
    const className = highlightClassName(node);
    return className ? (
      <span key={key} className={className}>
        {children}
      </span>
    ) : (
      <Fragment key={key}>{children}</Fragment>
    );
  });
}

function renderHighlightedCode(code: string, language: string): ReactNode {
  if (!language || code.length === 0 || code.length > MAX_CHAT_HIGHLIGHT_CHARS) return code;
  const normalized = normalizeLanguage(language);
  const grammar = CODE_HIGHLIGHT_ALIASES[normalized] ?? normalized;
  const nodes = highlightCodeTree(grammar, code);
  return nodes.length > 0 ? renderHighlightNodes(nodes, "hl") : code;
}

type VisualView = "preview" | "code";
const VISUAL_VIEWS: ReadonlyArray<SegmentedOption<VisualView>> = [
  { value: "preview", label: "Preview", icon: Eye },
  { value: "code", label: "Code", icon: Code },
];

// A visual in a message waits for Run preview, then shows in a fixed-height
// frame until Close, so the list keeps its place.
function ChatVisualRun(props: { source: VisualSource; title: string; testId?: string }) {
  const workspaceId = useShownWorkspaceId();
  const [running, setRunning] = useState(false);
  if (running && workspaceId) {
    return (
      <SandboxedVisualFrame
        {...props.source}
        workspaceId={workspaceId}
        title={props.title}
        mode="inline"
        autoRun
        onClose={() => setRunning(false)}
      />
    );
  }
  return (
    <div data-chat-control className="flex items-center gap-2 px-3 py-1.5 text-[12px] text-muted">
      <Play aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">This preview runs scripts.</span>
      <SecondaryButton
        size="row"
        data-testid={props.testId ? `${props.testId}-run` : undefined}
        disabled={!workspaceId}
        onClick={() => setRunning(true)}
      >
        Run preview
      </SecondaryButton>
    </div>
  );
}

function CodeBlock(props: ExtraProps) {
  const { suppressVisuals, testId } = useContext(ChatTextContext);
  const [view, setView] = useState<VisualView>("preview");
  const node = props.node as HastNode | undefined;
  const code = hastText(node).replace(/\n$/u, "");
  const language = codeBlockLanguage(node);
  const visual = language === "html-preview" && !suppressVisuals;
  return (
    <div className="mt-1.5 overflow-hidden rounded-md border border-line bg-panel-2 first:mt-0">
      <div
        data-chat-control
        className="flex min-h-7 items-center gap-2 border-b border-line bg-panel px-3"
      >
        <span className="min-w-0 flex-1 truncate text-[12px] text-muted">{language}</span>
        {visual ? (
          <SegmentedControl
            testId={testId ? `${testId}-visual-view` : undefined}
            label="Show as"
            value={view}
            options={VISUAL_VIEWS}
            onChange={setView}
          />
        ) : null}
        <CopyButton iconOnly label="Copy code" getText={() => code} />
      </div>
      {visual && view === "preview" ? (
        <ChatVisualRun
          source={{ html: code }}
          title="HTML preview"
          testId={testId ? `${testId}-visual` : undefined}
        />
      ) : (
        <pre className="m-0 overflow-x-auto whitespace-pre px-3 py-2.5 font-mono text-[12px] leading-5 text-ink">
          <code className="dohc-code-syntax">{renderHighlightedCode(code, language)}</code>
        </pre>
      )}
    </div>
  );
}

// An .html file the message names, as a card under it that runs on request.
function ChatFileVisual(props: { path: string; onOpen?: () => void; testId?: string }) {
  const name = fileDisplayName(props.path);
  return (
    <div
      data-chat-control
      data-testid={props.testId}
      className="mt-1.5 overflow-hidden rounded-md border border-line bg-panel-2"
    >
      <div className="flex min-h-7 items-center gap-2 border-b border-line bg-panel px-3">
        <Globe aria-hidden className="size-3.5 shrink-0 text-muted" />
        <span title={props.path} className="min-w-0 flex-1 truncate text-[12px] text-ink">
          {name}
        </span>
        {props.onOpen ? (
          <SecondaryButton size="row" onClick={props.onOpen}>
            Open file
          </SecondaryButton>
        ) : null}
      </div>
      <ChatVisualRun source={{ path: props.path }} title={name} testId={props.testId} />
    </div>
  );
}

// Each block keeps 6px from the one before it, and none from the edges, so a
// one-line message stays one line tall.
const BLOCK = "mb-0 mt-1.5 first:mt-0";
const LIST = `${BLOCK} pl-[22px] marker:text-muted [li>&]:mt-0.5`;
const HEADING = `${BLOCK} text-[15px] font-semibold leading-[22px]`;
type Children = { children?: ReactNode };

const COMPONENTS = {
  p: (props: Children) => <p className={BLOCK}>{props.children}</p>,
  ul: (props: Children) => <ul className={`${LIST} list-disc`}>{props.children}</ul>,
  ol: (props: Children & { start?: number }) => (
    <ol start={props.start} className={`${LIST} list-decimal`}>
      {props.children}
    </ol>
  ),
  li: (props: Children & { className?: string }) => (
    <li className={`mt-0.5 first:mt-0 ${props.className === "task-list-item" ? "list-none" : ""}`}>
      {props.children}
    </li>
  ),
  // A task box shows its state and takes no click.
  input: (props: { checked?: boolean }) => (
    <input
      type="checkbox"
      checked={props.checked ?? false}
      disabled
      readOnly
      className="m-0 -ml-[22px] mr-[9px] size-[13px] align-[-2px] accent-accent"
    />
  ),
  h1: (props: Children) => <h1 className={HEADING}>{props.children}</h1>,
  h2: (props: Children) => <h2 className={HEADING}>{props.children}</h2>,
  h3: (props: Children) => <h3 className={HEADING}>{props.children}</h3>,
  h4: (props: Children) => <h4 className={HEADING}>{props.children}</h4>,
  h5: (props: Children) => <h5 className={HEADING}>{props.children}</h5>,
  h6: (props: Children) => <h6 className={HEADING}>{props.children}</h6>,
  strong: (props: Children) => <strong className="font-semibold">{props.children}</strong>,
  blockquote: (props: Children) => (
    <blockquote className={`${BLOCK} mx-0 border-l-2 border-line pl-3 text-muted`}>
      {props.children}
    </blockquote>
  ),
  hr: () => <hr className={`${BLOCK} h-0 border-0 border-t border-line`} />,
  code: (props: Children) => (
    <code className="rounded bg-panel-2 px-[5px] py-px font-mono text-[12px]">
      {props.children}
    </code>
  ),
  pre: CodeBlock,
  a: ChatLink,
  // A remote image would tell its server who read the message, so it shows
  // as a link to the image instead, or as its text inside another link.
  img: (props: { src?: string; alt?: string }) => (
    <ChatLink href={props.src}>{props.alt || props.src}</ChatLink>
  ),
  table: (props: Children) => (
    <div className={`${BLOCK} overflow-hidden rounded-lg border border-line`}>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-[13px] leading-5">{props.children}</table>
      </div>
    </div>
  ),
  th: (props: Children & { style?: CSSProperties }) => (
    <th
      style={props.style}
      className="border-b border-r border-line bg-panel px-2.5 py-1.5 text-left font-semibold last:border-r-0"
    >
      {props.children}
    </th>
  ),
  td: (props: Children & { style?: CSSProperties }) => (
    <td style={props.style} className="border-r border-t border-line px-2.5 py-1.5 last:border-r-0">
      {props.children}
    </td>
  ),
  span: ChipSpan,
} satisfies Components;

function drawTree(tree: HastRoot): ReactNode {
  return toJsxRuntime(tree, {
    Fragment,
    jsx,
    jsxs,
    components: COMPONENTS,
    passKeys: true,
    passNode: true,
    ignoreInvalidStyle: true,
  });
}

// File and work links in source order, before a body's chips are known.
function chatLinkRanges(body: string) {
  const { files, works } = scanChatLinks(body);
  return works.length === 0 ? files : [...files, ...works].sort((a, b) => a.start - b.start);
}

// The words of the body with its chips, as one paragraph with its line
// breaks. `strip` drops Markdown syntax; a body without any skips it. Before
// its chips are known, page references still keep their names as typed. Its
// .html files are the ones among the chips it keeps.
function drawPlainText(body: string, chips: readonly Chip[], strip: boolean) {
  const kept = chips.length > 0 || !strip ? chips : chatLinkRanges(body);
  const { text, atoms } = strip
    ? stripMarkdown(body, kept)
    : {
        text: body,
        atoms: kept.map((chip, index) => ({ start: chip.start, end: chip.end, index })),
      };
  const content: ReactNode[] = [];
  const pushText = (piece: string, key: number) =>
    piece.split(/\r?\n|\r/u).forEach((line, at) => {
      if (at > 0) content.push(<br key={`${key}:${at}`} />, "\n");
      if (line) content.push(line);
    });
  let cursor = 0;
  for (const atom of atoms) {
    pushText(text.slice(cursor, atom.start), cursor);
    const words = text.slice(atom.start, atom.end);
    content.push(
      chips[atom.index] ? (
        <ChipView key={`chip:${atom.start}`} index={atom.index}>
          {words}
        </ChipView>
      ) : (
        words
      ),
    );
    cursor = atom.end;
  }
  pushText(text.slice(cursor), cursor);
  const shown = atoms.flatMap((atom) => chips[atom.index] ?? []);
  return { content: <p className={BLOCK}>{content}</p>, htmlFiles: htmlFilesOf(shown) };
}

// Copying a whole message copies what its author wrote, Markdown and all,
// unless the source holds something the reader could not see. A selection
// inside it, or across messages, copies the text as shown.
function copySource(event: ClipboardEvent<HTMLDivElement>, body: string, copiesSource: boolean) {
  if (!copiesSource) return;
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  const root = event.currentTarget;
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return;
  const edges = textEdges(root);
  if (
    !edges ||
    !range.isPointInRange(edges.first, edges.firstOffset) ||
    !range.isPointInRange(edges.last, edges.lastOffset)
  ) {
    return;
  }
  event.preventDefault();
  event.clipboardData.setData("text/plain", body);
}

// The first and last characters of the message's own text, leaving out
// controls and live regions such as a code block's Copy and its "Copied". A
// page chip is a button, and its name is the message's text.
function textEdges(root: HTMLElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      const control = node.parentElement?.closest(
        "[data-chat-control], [aria-live], [role=status]",
      );
      if (control && root.contains(control)) return NodeFilter.FILTER_REJECT;
      return node.nodeValue?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const first = walker.nextNode() as Text | null;
  if (!first) return null;
  let last = first;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) last = node as Text;
  return {
    first,
    firstOffset: first.data.length - first.data.trimStart().length,
    last,
    lastOffset: last.data.trimEnd().length,
  };
}

// Text the Markdown parser would turn into one paragraph of the same text:
// nothing Markdown or GFM gives meaning to, no blank line, and no edge
// spaces. Most chat lines are like this, so they skip the parser.
const MARKDOWN_SYNTAX = /[\\`*_~[\]<>&|#!:]|\w@|www\.|^\s|\s$|^(?:[-+=]|\d+[.)])/mu;

interface Drawn {
  content: ReactNode;
  chips: readonly Chip[];
  // The .html files the shown text names, each once, for preview cards.
  htmlFiles: readonly string[];
  copiesSource: boolean;
  weight: number;
}

const textOnly = (body: string, chips: readonly Chip[]): Drawn => ({
  ...drawPlainText(body, chips, true),
  chips,
  copiesSource: false,
  weight: 0,
});

// Only the chips the tree draws count, so a name inside code adds no card.
function htmlFilesOf(chips: readonly Chip[], tree?: HastRoot): string[] {
  const drawn: Chip[] = [];
  const walk = (node: HastNodes) => {
    const chip = node.type === "element" ? chips[Number(node.properties.dataChatChip)] : undefined;
    if (chip) drawn.push(chip);
    if ("children" in node) node.children.forEach(walk);
  };
  if (tree) walk(tree);
  const paths = (tree ? drawn : chips).flatMap((chip) =>
    chip.kind === "file" && !chip.heading && isHtmlPath(chip.target.path) ? [chip.target.path] : [],
  );
  return [...new Set(paths)];
}

// Drawn bodies of recent messages, so reopening a chat or scrolling back to a
// message skips the parse, oldest dropped first past the size limit. The key
// holds the body and what its chips depend on. An entry weighs its key and
// its tree.
export function createDrawnCache<Value>(maxWeight: number) {
  const entries = new Map<string, { value: Value; weight: number }>();
  let total = 0;
  return {
    remember(key: string, value: Value, treeWeight = 0) {
      const known = entries.get(key);
      if (known) {
        entries.delete(key);
        total -= known.weight;
      }
      const weight = key.length + treeWeight;
      entries.set(key, { value, weight });
      total += weight;
      for (const [oldest, entry] of entries) {
        if (total <= maxWeight) break;
        entries.delete(oldest);
        total -= entry.weight;
      }
    },
    recall(key: string): Value | undefined {
      const entry = entries.get(key);
      if (entry !== undefined) {
        entries.delete(key);
        entries.set(key, entry);
      }
      return entry?.value;
    },
  };
}

const { remember, recall } = createDrawnCache<Drawn>(2_000_000);
// Bodies the parser gave up on this session, by hash, so none is tried again
// whatever its chips depend on.
const gaveUp = new Set<number>();
const parsing = new Map<string, Promise<Drawn>>();

// cyrb53: a 53-bit string hash.
function hash(text: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

// Chips depend on the mention candidates and the attachments, so a body with
// an "@" keys on them too, through a short id per distinct list. Equal lists
// share an id while the table holds them; past its size the table starts
// again, and no id is reused, so a key never names another list's chips.
const listIds = new WeakMap<object, string>();
const contentIds = new Map<string, string>();
const CONTENT_IDS_MAX = 64;
let nextListId = 0;
function listId(list: object, content: () => unknown): string {
  let id = listIds.get(list);
  if (id === undefined) {
    const text = JSON.stringify(content());
    id = contentIds.get(text);
    if (id === undefined) {
      if (contentIds.size >= CONTENT_IDS_MAX) contentIds.clear();
      id = `${nextListId++}`;
      contentIds.set(text, id);
    }
    listIds.set(list, id);
  }
  return id;
}

function drawKey(
  body: string,
  candidates: readonly MentionCandidate[],
  attachments: readonly ChatAttachmentRecord[],
) {
  if (!body.includes("@")) return body;
  const people = listId(candidates, () =>
    candidates.map((candidate) => [candidate.kind, candidate.handle]),
  );
  return `${body}\u0000${people}\u0000${listId(attachments, () => attachments)}`;
}

// Draws a body on the main thread when that is cheap and safe; null means it
// goes to the worker.
function drawNow(
  key: string,
  body: string,
  candidates: readonly MentionCandidate[],
  attachments: readonly ChatAttachmentRecord[],
): Drawn | null {
  const known = recall(key);
  if (known) return known;
  if (!MARKDOWN_SYNTAX.test(body)) {
    const chips = chatChips(body, candidates, attachments);
    return {
      ...drawPlainText(body, chips, false),
      chips,
      copiesSource: true,
      weight: 0,
    };
  }
  const sync = fitsMainThread(body);
  if (gaveUp.has(hash(body)))
    return textOnly(body, sync ? chatChips(body, candidates, attachments) : []);
  if (!sync) return null;
  const chips = chatChips(body, candidates, attachments);
  let value: Drawn | undefined;
  try {
    const parsed = parseChatMarkdown(body, chips);
    if (withinChatMarkdownLimits(parsed)) {
      value = {
        content: drawTree(parsed.tree),
        chips,
        htmlFiles: htmlFilesOf(chips, parsed.tree),
        copiesSource: parsed.copiesSource,
        weight: chatMarkdownWeight(parsed),
      };
    }
  } catch {
    value = undefined;
  }
  if (!value) {
    gaveUp.add(hash(body));
    value = textOnly(body, chips);
  }
  remember(key, value, value.weight);
  return value;
}

function drawLater(
  key: string,
  body: string,
  candidates: readonly MentionCandidate[],
  attachments: readonly ChatAttachmentRecord[],
): Promise<Drawn> {
  let pending = parsing.get(key);
  if (pending) return pending;
  pending = parseChatInWorker({ body, candidates, attachments }).then((answer) => {
    parsing.delete(key);
    let value: Drawn | undefined;
    if (answer?.parsed) {
      try {
        const { tree, copiesSource, weight } = answer.parsed;
        value = {
          content: drawTree(tree),
          chips: answer.chips,
          htmlFiles: htmlFilesOf(answer.chips, tree),
          copiesSource,
          weight,
        };
      } catch {
        value = undefined;
      }
    }
    if (!value) {
      gaveUp.add(hash(body));
      value = textOnly(body, answer?.chips ?? []);
    }
    remember(key, value, value.weight);
    return value;
  });
  parsing.set(key, pending);
  return pending;
}

const NO_ATTACHMENTS: readonly ChatAttachmentRecord[] = [];

// Memoized per message: the body is read again only when it, the mention
// candidates or the attachments change.
export const ChatMarkdown = memo(function ChatMarkdown(props: {
  body: string;
  candidates: readonly MentionCandidate[];
  attachments?: readonly ChatAttachmentRecord[];
  testId?: string;
  onOpenPath?: (path: string, headingAnchor?: string) => void;
  suppressVisuals?: boolean;
  className?: string;
}) {
  const { body, candidates } = props;
  const attachments = props.attachments ?? NO_ATTACHMENTS;
  const key = useMemo(
    () => drawKey(body, candidates, attachments),
    [body, candidates, attachments],
  );
  const now = useMemo(
    () => drawNow(key, body, candidates, attachments),
    [key, body, candidates, attachments],
  );
  const [later, setLater] = useState<{ key: string; value: Drawn } | null>(null);
  useEffect(() => {
    if (now) return;
    let current = true;
    void drawLater(key, body, candidates, attachments).then((value) => {
      if (current) setLater({ key, value });
    });
    return () => {
      current = false;
    };
  }, [now, key, body, candidates, attachments]);
  const ready = now ?? (later?.key === key ? later.value : null);
  const shown = useMemo(() => ready ?? textOnly(body, []), [ready, body]);
  const { testId, onOpenPath, suppressVisuals } = props;
  const scope = useMemo(
    () => ({ chips: shown.chips, testId, onOpenPath, suppressVisuals }),
    [shown.chips, testId, onOpenPath, suppressVisuals],
  );
  const htmlFiles = suppressVisuals ? [] : shown.htmlFiles;
  return (
    <div
      data-testid={props.testId}
      onCopy={(event) => copySource(event, body, shown.copiesSource)}
      className={`min-w-0 select-text cursor-text break-words text-[14px] leading-[22px] text-ink ${props.className ?? ""}`}
    >
      <ChatTextContext value={scope}>{shown.content}</ChatTextContext>
      {htmlFiles.map((path) => (
        <ChatFileVisual
          key={path}
          path={path}
          onOpen={onOpenPath ? () => onOpenPath(path) : undefined}
          testId={testId ? `${testId}-file-visual` : undefined}
        />
      ))}
    </div>
  );
});
