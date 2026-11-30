import { leadingFrontmatter } from "@dohc/ydoc-projection/frontmatter";
import { isRecordId } from "@dohc/workspace-contracts/collection-values";
import { frontmatterEntries } from "../markdown/frontmatter";
import { splitDiffLines } from "./unifiedDiff";

export type PropertyChange = { key: string; before: string | null; after: string | null };

type Side = {
  properties: Map<string, string>;
  body: string | undefined;
  lines: number;
  recordId: string | null;
};

function readSide(text: string | undefined): Side {
  const block = text === undefined ? undefined : leadingFrontmatter(text);
  if (text === undefined || !block?.readable)
    return { properties: new Map(), body: text, lines: 0, recordId: null };
  const properties = new Map<string, string>();
  let recordId: string | null = null;
  for (const entry of frontmatterEntries(text)) {
    if (entry.key === "id" && typeof entry.rawValue === "string" && isRecordId(entry.rawValue)) {
      recordId = entry.rawValue;
      continue;
    }
    properties.set(entry.key, entry.value);
  }
  return {
    properties,
    body: text.slice(block.text.length),
    lines: splitDiffLines(block.text).length,
    recordId,
  };
}

/** A change's properties apart from its text, as a person sees them: by
 * name, with the record id dohc writes left out. */
export function momentProperties(before: string | undefined, after: string | undefined) {
  const was = readSide(before);
  const now = readSide(after);
  const changes: PropertyChange[] = [];
  for (const key of new Set([...now.properties.keys(), ...was.properties.keys()])) {
    const from = was.properties.get(key) ?? null;
    const to = now.properties.get(key) ?? null;
    if (from !== to) changes.push({ key, before: from, after: to });
  }
  return {
    changes,
    before: was,
    after: now,
    unchanged:
      before !== undefined && after !== undefined && changes.length === 0 && was.body === now.body,
    onlyRecordId: was.recordId !== now.recordId,
  };
}
