import {
  AppWindow,
  Aperture,
  Asterisk,
  CodeXml,
  Link,
  Plug,
  SquareTerminal,
  Bot,
  Database,
  File,
  FileBraces,
  FileCode,
  FileDiff,
  FileHeadphone,
  FileSpreadsheet,
  FileText,
  FileType,
  Gift,
  Globe,
  Hash,
  History,
  House,
  Image,
  Layers,
  MessageCircle,
  PenTool,
  Table2,
  Users,
  Waypoints,
  type LucideIcon,
} from "lucide-react";
import {
  FILE_KIND_RECORDS,
  fileKindForPath,
  type FileKindRecord,
} from "@dohc/workspace-contracts/kinds";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";

const GLYPHS: Record<FileKindRecord["glyphId"], LucideIcon> = {
  file: File,
  "file-text": FileText,
  "file-spreadsheet": FileSpreadsheet,
  "file-code": FileCode,
  "file-braces": FileBraces,
  "file-type": FileType,
  "file-headphone": FileHeadphone,
  "pen-tool": PenTool,
  image: Image,
  database: Database,
  globe: Globe,
};

export function KindGlyph(props: {
  kind: FileKindRecord;
  size: number;
  className?: string;
  labelled?: boolean;
}) {
  const Glyph = GLYPHS[props.kind.glyphId];
  const label = props.labelled
    ? { role: "img", "aria-label": props.kind.name }
    : { "aria-hidden": true };
  return <Glyph {...label} size={props.size} className={`shrink-0 ${props.className ?? ""}`} />;
}

// The listing, not the file name, says whether a file is a database: the kind
// registry matches `.db` by extension alone.
export function listedFileKind(
  path: string,
  listed: WorkspaceFileEntry["kind"] | null | undefined,
): FileKindRecord {
  if (listed === "database") return FILE_KIND_RECORDS.database;
  const kind = fileKindForPath(path);
  return kind.displayKind === "database" ? FILE_KIND_RECORDS.binary : kind;
}

// A listed file's mark: a page's `icon` frontmatter emoji stands in for its
// kind glyph (Notion-style), in a box the glyph's size so the name does not
// move.
export function FileGlyph(props: {
  kind: FileKindRecord;
  icon: string | undefined;
  size: number;
  className?: string;
}) {
  if (!props.icon)
    return <KindGlyph kind={props.kind} size={props.size} className={props.className} />;
  return <EmojiGlyph icon={props.icon} size={props.size} />;
}

function EmojiGlyph(props: { icon: string; size: number }) {
  return (
    <span
      aria-hidden
      style={{ width: props.size, height: props.size, fontSize: props.size - 2 }}
      className="grid shrink-0 place-items-center overflow-hidden leading-none"
    >
      {props.icon}
    </span>
  );
}

export type ObjectKind =
  | "app"
  | "collection"
  | "group"
  | "chat"
  | "agent"
  | "compare"
  | "change"
  | "graph"
  | "history"
  | "home"
  | "news"
  | "sharing";

export const AgentGlyph: LucideIcon = Bot;

const AGENT_SYMBOLS = {
  claude: Asterisk,
  codex: SquareTerminal,
  opencode: CodeXml,
  "t3-code": Aperture,
  mcp: Plug,
  link: Link,
  custom: Bot,
};

export function AgentToolSymbol({ tool }: { tool: keyof typeof AGENT_SYMBOLS }) {
  const Icon = AGENT_SYMBOLS[tool];
  return (
    <span data-agent-symbol={tool}>
      <Icon size={15} strokeWidth={2.2} aria-hidden />
    </span>
  );
}

export const OBJECT_GLYPHS: Record<ObjectKind, LucideIcon> = {
  app: AppWindow,
  collection: Table2,
  group: Hash,
  chat: MessageCircle,
  agent: AgentGlyph,
  compare: Layers,
  change: FileDiff,
  graph: Waypoints,
  history: History,
  home: House,
  news: Gift,
  sharing: Users,
};

export function isObjectKind(kind: string): kind is ObjectKind {
  return Object.hasOwn(OBJECT_GLYPHS, kind);
}

export function ObjectGlyph(props: {
  kind: ObjectKind;
  icon?: string | undefined;
  size: number;
  className?: string;
}) {
  if (props.icon) return <EmojiGlyph icon={props.icon} size={props.size} />;
  const Glyph = OBJECT_GLYPHS[props.kind];
  return <Glyph aria-hidden size={props.size} className={`shrink-0 ${props.className ?? ""}`} />;
}
