/** Display metadata only. Media types, read/write policy and live sessions have separate classifiers. */
export type FileDisplayKind =
  | "markdown"
  | "drawing"
  | "csv"
  | "json"
  | "text"
  | "code"
  | "image"
  | "audio"
  | "pdf"
  | "database"
  | "binary";

type KindGlyphId =
  | "file"
  | "file-text"
  | "file-spreadsheet"
  | "file-code"
  | "file-braces"
  | "file-type"
  | "file-headphone"
  | "pen-tool"
  | "image"
  | "database"
  | "globe";

export interface FileKindRecord {
  readonly displayKind: FileDisplayKind;
  readonly name: string;
  readonly glyphId: KindGlyphId;
  readonly extensions: readonly string[];
  readonly opens: {
    readonly content: "text" | "asset" | "database" | "unsupported";
  };
}

export const FILE_KIND_RECORDS = {
  markdown: {
    displayKind: "markdown",
    name: "Document",
    glyphId: "file-text",
    extensions: ["md", "markdown"],
    opens: { content: "text" },
  },
  drawing: {
    displayKind: "drawing",
    name: "Sketch",
    glyphId: "pen-tool",
    extensions: ["excalidraw"],
    opens: { content: "text" },
  },
  csv: {
    displayKind: "csv",
    name: "CSV table",
    glyphId: "file-spreadsheet",
    extensions: ["csv", "tsv", "tab"],
    opens: { content: "text" },
  },
  json: {
    displayKind: "json",
    name: "Data",
    glyphId: "file-braces",
    extensions: ["json", "xml", "yaml", "yml", "toml", "ini", "env"],
    opens: { content: "text" },
  },
  text: {
    displayKind: "text",
    name: "Text",
    glyphId: "file-type",
    extensions: ["txt", "log"],
    opens: { content: "text" },
  },
  code: {
    displayKind: "code",
    name: "Code",
    glyphId: "file-code",
    extensions: [
      "css",
      "scss",
      "sass",
      "less",
      "js",
      "jsx",
      "ts",
      "tsx",
      "mjs",
      "cjs",
      "sql",
      "sh",
      "bash",
      "zsh",
      "ps1",
      "py",
      "rb",
      "go",
      "rs",
      "java",
      "c",
      "cpp",
      "h",
      "hpp",
      "html",
      "htm",
    ],
    opens: { content: "text" },
  },
  image: {
    displayKind: "image",
    name: "Image",
    glyphId: "image",
    extensions: ["png", "jpg", "jpeg", "webp", "gif", "svg"],
    opens: { content: "asset" },
  },
  audio: {
    displayKind: "audio",
    name: "Audio",
    glyphId: "file-headphone",
    extensions: ["m4a", "mp3", "wav", "ogg"],
    opens: { content: "asset" },
  },
  pdf: {
    displayKind: "pdf",
    name: "PDF",
    glyphId: "file",
    extensions: ["pdf"],
    opens: { content: "asset" },
  },
  database: {
    displayKind: "database",
    name: "Database",
    glyphId: "database",
    extensions: ["sqlite", "sqlite3", "db"],
    opens: { content: "database" },
  },
  binary: {
    displayKind: "binary",
    name: "File",
    glyphId: "file",
    extensions: [],
    opens: { content: "unsupported" },
  },
} as const satisfies {
  [Kind in FileDisplayKind]: FileKindRecord & {
    readonly displayKind: Kind;
  };
};

/** An HTML file opens as code; only its glyph sets it apart. */
export const HTML_FILE_KIND: FileKindRecord = {
  ...FILE_KIND_RECORDS.code,
  name: "Web page",
  glyphId: "globe",
  extensions: ["html", "htm"],
};

const KIND_BY_EXTENSION = new Map<string, FileKindRecord>(
  [...Object.values(FILE_KIND_RECORDS), HTML_FILE_KIND].flatMap((record) =>
    record.extensions.map((extension) => [extension, record] as const),
  ),
);

/** Preserves the renderer's last-dot classification, including dotfiles. */
export function fileKindForPath(path: string): FileKindRecord {
  const dot = path.lastIndexOf(".");
  const extension = dot === -1 ? "" : path.slice(dot + 1).toLowerCase();
  return KIND_BY_EXTENSION.get(extension) ?? FILE_KIND_RECORDS.binary;
}

/** A file's name as every list, tab, palette, and graph shows it. */
export function fileDisplayName(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (fileKindForPath(name).displayKind !== "markdown") return name;
  return name.slice(0, name.lastIndexOf(".")) || name;
}
