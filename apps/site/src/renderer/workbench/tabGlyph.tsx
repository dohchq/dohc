import {
  FILE_KIND_RECORDS,
  HTML_FILE_KIND,
  type FileDisplayKind,
} from "@dohc/workspace-contracts/kinds";
import type { WorkspaceFileEntry } from "../../../../desktop/src/ipc/bridgeContract";
import {
  FileGlyph,
  isObjectKind,
  listedFileKind,
  ObjectGlyph,
  type ObjectKind,
} from "../../../../desktop/src/renderer/ui/KindGlyph";
import { parseTab, TAB_KINDS } from "../../../../desktop/src/renderer/workbench/workbenchState";

// An open tab's mark, wherever the tab is listed: the strip, its overflow
// menu and Explorer's open editors. A file draws its listed kind, or its
// page emoji; a new page draws a page; an agent's chat draws the agent glyph;
// every other tab draws its object's glyph. An HTML file draws its own glyph.
// Primitives, so a memoized row compares them by value.
export type TabMark = { glyph: FileDisplayKind | ObjectKind | "html"; icon: string | undefined };

export function tabMark(
  path: string,
  files: ReadonlyMap<string, WorkspaceFileEntry> | undefined,
  object?: ObjectKind,
  tabIcons?: ReadonlyMap<string, string>,
): TabMark {
  if (object) return { glyph: object, icon: tabIcons?.get(path) };
  const tab = parseTab(path);
  const glyph = TAB_KINDS[tab.kind].glyph(tab);
  if (glyph) return { glyph, icon: tabIcons?.get(path) };
  const entry = files?.get(path);
  const kind = listedFileKind(path, entry?.kind);
  return { glyph: kind === HTML_FILE_KIND ? "html" : kind.displayKind, icon: entry?.icon };
}

export function TabGlyph(props: TabMark & { size: number; className?: string }) {
  return isObjectKind(props.glyph) ? (
    <ObjectGlyph
      kind={props.glyph}
      icon={props.icon}
      size={props.size}
      className={props.className}
    />
  ) : (
    <FileGlyph
      kind={props.glyph === "html" ? HTML_FILE_KIND : FILE_KIND_RECORDS[props.glyph]}
      icon={props.icon}
      size={props.size}
      className={props.className}
    />
  );
}
