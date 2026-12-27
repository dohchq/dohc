import { cursorText } from "./cursorText";
import { makeTriggerPlugin } from "./triggerPlugin";

import type { Node as ProseMirrorNode, ResolvedPos } from "@tiptap/pm/model";
import { PluginKey, type Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";
import { type AutocompleteState } from "./wikilinkPlugin";
import { EMOJI_DATA, type EmojiEntry } from "./emojiData";

export const emojiPluginKey = new PluginKey("dohc-emoji");

const EMOJI_BY_SHORTCODE: ReadonlyMap<string, EmojiEntry> = new Map(
  EMOJI_DATA.flatMap((entry) =>
    [entry.shortcode, ...(entry.aliases ?? [])].map((name) => [name, entry] as const),
  ),
);

// Start offering matches after two characters at a word boundary.
const EMOJI_TRIGGER_RE = /(?<=^|\s):([a-zA-Z0-9_+-]{2,})$/;

// A complete shortcode may be a single character, such as :x: or :v:.
const EMOJI_COMPLETE_RE = /(?<=^|\s):([a-zA-Z0-9_+-]+):$/;

type CompleteEmojiShortcode = {
  from: number;
  to: number;
  shortcode: string;
};

/** Pure: detect a JUST-CLOSED `:shortcode:` at the cursor (the closing
 *  colon is the last character before cursorPos). Doesn't check whether
 *  the shortcode is actually known — callers combine this with
 *  `EMOJI_BY_SHORTCODE`. */
export function detectCompleteEmojiShortcode(
  doc: ProseMirrorNode,
  cursorPos: number,
  position?: ResolvedPos,
): CompleteEmojiShortcode | null {
  const run = cursorText(doc, cursorPos, position);
  if (!run) return null;
  const before = run.text;
  const m = EMOJI_COMPLETE_RE.exec(before);
  if (!m) return null;
  return {
    from: run.from + before.length - m[0].length,
    to: cursorPos,
    shortcode: m[1] ?? "",
  };
}

/** Pure: did this batch of transactions insert text ending in a colon exactly
 *  at `cursorPos` (the post-transaction selection head)? This is the signal
 *  that the LOCAL user just typed the closing `:` of a shortcode, and it is
 *  what gates the Slack-style auto-insert.
 *
 *  Without it, `appendTransaction` fires on any doc-changing transaction whose
 *  cursor happens to sit right after a literal `:shortcode:` — most notably a
 *  remote collaborator's edit (a y-sync transaction changes the doc while the
 *  local selection is merely mapped in place), which would silently rewrite a
 *  literal the user intentionally left in prose. A remote/unrelated edit does
 *  not carry a ReplaceStep inserting the closing colon at the local cursor, so
 *  it no longer triggers. */
function insertedClosingColonAtCursor(
  transactions: readonly Transaction[],
  cursorPos: number,
): boolean {
  for (let t = 0; t < transactions.length; t++) {
    const tr = transactions[t];
    if (!tr.docChanged) continue;
    for (let i = 0; i < tr.steps.length; i++) {
      const step = tr.steps[i];
      if (!(step instanceof ReplaceStep)) continue;
      const slice = step.slice;
      if (slice.size === 0) continue;
      const inserted = slice.content.textBetween(0, slice.content.size, "\n", "\n");
      if (!inserted.endsWith(":")) continue;
      // Position just past the inserted content, in this step's output doc…
      let end = step.from + slice.size;
      end = tr.mapping.slice(i + 1).map(end);
      // …then through every later transaction in the batch, landing in the
      // same coordinate space as `cursorPos` (newState).
      for (let k = t + 1; k < transactions.length; k++) {
        end = transactions[k].mapping.map(end);
      }
      if (end === cursorPos) return true;
    }
  }
  return false;
}

/** Build the emoji-trigger plugin.
 *  - `appendTransaction` handles the "typed the closing colon of a known
 *    shortcode" auto-insert, folded into the same transaction that typed
 *    the colon (no extra dispatch cycle). It only fires when the local user
 *    actually typed that closing colon (see `insertedClosingColonAtCursor`),
 *    never on remote/undo/other doc changes that leave the cursor after a
 *    pre-existing literal shortcode.
 *  - `view.update` handles the open-picker notification, same pattern as
 *    makeMentionPlugin / makeWikilinkPlugin. */
export function makeEmojiPlugin(onAutocompleteChange: (s: AutocompleteState) => void) {
  return makeTriggerPlugin(
    {
      key: emojiPluginKey,
      appendTransaction(transactions, _oldState, newState) {
        const sel = newState.selection;
        if (!sel.empty) return null;
        if (!insertedClosingColonAtCursor(transactions, sel.from)) return null;
        const found = detectCompleteEmojiShortcode(newState.doc, sel.from, sel.$from);
        if (!found) return null;
        const entry = EMOJI_BY_SHORTCODE.get(found.shortcode);
        if (!entry) return null;
        return newState.tr.insertText(entry.emoji, found.from, found.to);
      },
    },
    EMOJI_TRIGGER_RE,
    onAutocompleteChange,
  );
}
