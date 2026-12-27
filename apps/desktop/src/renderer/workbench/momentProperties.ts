import {
  frontmatterValueFlowYaml,
  frontmatterValueYaml,
  leadingFrontmatter,
} from "@dohc/ydoc-projection/frontmatter";
import { isRecordId } from "@dohc/workspace-contracts/collection-values";
import { frontmatterEntries } from "../markdown/frontmatter";
import { splitDiffLines } from "@dohc/workspace-contracts/text-diff";

export type PropertyChange = { key: string; before: string | null; after: string | null };

type Property = { shown: string; typed: string; exact: string };

type Side = {
  properties: Map<string, Property>;
  body: string | undefined;
  lines: number;
  recordId: string | null;
};

function readSide(path: string, text: string | undefined): Side {
  const block =
    text === undefined || !/\.(md|markdown)$/i.test(path) ? undefined : leadingFrontmatter(text);
  if (text === undefined || !block?.readable)
    return { properties: new Map(), body: text, lines: 0, recordId: null };
  const properties = new Map<string, Property>();
  let recordId: string | null = null;
  for (const entry of frontmatterEntries(text)) {
    if (entry.key === "id" && typeof entry.rawValue === "string" && isRecordId(entry.rawValue)) {
      recordId = entry.rawValue;
      continue;
    }
    properties.set(entry.key, {
      shown: entry.value,
      typed: frontmatterValueFlowYaml(entry.rawValue),
      exact: frontmatterValueYaml(entry.rawValue),
    });
  }
  const rest = text.slice(block.text.length);
  const separator = /^\r?\n/.exec(rest)?.[0] ?? "";
  return {
    properties,
    body: rest.slice(separator.length),
    lines: splitDiffLines(block.text).length + (separator ? 1 : 0),
    recordId,
  };
}

function changeOf(key: string, from: Property | undefined, to: Property | undefined) {
  if (from?.exact === to?.exact) return null;
  const sameWords = from !== undefined && to !== undefined && from.shown === to.shown;
  return {
    key,
    before: from === undefined ? null : sameWords ? from.typed : from.shown,
    after: to === undefined ? null : sameWords ? to.typed : to.shown,
  };
}

/** A change's properties apart from its text, as a person sees them: by
 * name, with the record id dohc writes left out. Only Markdown files have
 * properties. */
export function momentProperties(
  path: string,
  before: string | undefined,
  after: string | undefined,
) {
  const was = readSide(path, before);
  const now = readSide(path, after);
  const changes: PropertyChange[] = [];
  for (const key of new Set([...now.properties.keys(), ...was.properties.keys()])) {
    const change = changeOf(key, was.properties.get(key), now.properties.get(key));
    if (change) changes.push(change);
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
