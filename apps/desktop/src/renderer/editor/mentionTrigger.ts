// Notion-style `@`-mention trigger for page wikilinks.
//
// A second trigger surface over the same wikilink node used by the
// `[[` autocomplete (see wikilinkPlugin.ts) — no new schema, no new
// node type. Typing `@query` at a word boundary opens the shared
// `WikilinkPicker`; picking a file inserts a real `wikilink` atom
// node (`dohc-markdown-extensions.ts`'s `DohcWikilink`) labeled with the file's
// display name, so it reads like a mention pill. Pill rendering,
// click-to-open, and broken-link styling all come from the existing
// node — this module only detects the trigger.

import { PluginKey } from "@tiptap/pm/state";
import { makeTriggerPlugin } from "./triggerPlugin";
import { type AutocompleteState } from "./wikilinkPlugin";

export const mentionPluginKey = new PluginKey("dohc-mention");

// `(?<=^|\s)` — the `@` must be the first character of the text run
// (start-of-block, approximated the same way wikilinkPlugin does: by
// only looking within the current text node) or immediately follow
// whitespace. The query itself excludes whitespace, `@` (so a second
// `@` starts a fresh trigger instead of extending the query) and `[`
// (so typing a `[[` wikilink trigger mid-query cleanly hands off
// instead of being swallowed as mention text).
const MENTION_RE = /(?<=^|\s)@([^\s@[]*)$/;

/** Build the mention-trigger plugin. Detection-only — no
 *  decorations of its own. Once a file is picked, the inserted
 *  `wikilink` node is rendered by the extension's own node view, and
 *  while the query is still being typed the raw `@query` text is
 *  just plain text (nothing to hide/replace). Mirrors
 *  makeWikilinkPlugin's `view()` + change-notify pattern. */
export function makeMentionPlugin(onAutocompleteChange: (s: AutocompleteState) => void) {
  return makeTriggerPlugin(
    {
      key: mentionPluginKey,
    },
    MENTION_RE,
    onAutocompleteChange,
  );
}
