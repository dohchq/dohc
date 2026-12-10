import { fileKindForPath, type FileKindRecord } from "@dohc/workspace-contracts/kinds";
import {
  Database,
  File,
  FileBraces,
  FileCode,
  FileHeadphone,
  FileSpreadsheet,
  FileText,
  FileType,
  Globe,
  Image,
  PenTool,
  type LucideIcon,
  type LucideProps,
} from "./icons";

// The desktop's kind glyphs (apps/desktop/src/renderer/ui/KindGlyph.tsx), one per kind in the shared registry.
const GLYPHS = {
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
} satisfies Record<FileKindRecord["glyphId"], LucideIcon>;

/** The glyph for a file's kind, by its path. */
export const kindIcon = (path: string): LucideIcon => GLYPHS[fileKindForPath(path).glyphId];

export function KindGlyph({ path, ...props }: LucideProps & { path: string }) {
  const Glyph = kindIcon(path);
  return <Glyph {...props} />;
}
