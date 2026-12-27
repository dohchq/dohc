// Prose spans the editor decorates. Offsets are UTF-16 code units.
type InlineAtom = {
  kind: "value";
  /** doc offset of the opening `{` within the parsed text */
  start: number;
  /** doc offset just past the closing `}` */
  end: number;
};

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
// ASCII punctuation (incl. braces) — used to recognise an escaped
// punctuation char in prose so it never opens an atom.
const ASCII_PUNCT = /[!-/:-@[-`{-~]/;
// Round-trip-escapable set: ASCII punctuation excluding `{` and `}`.
// A markdown serializer (mdast-util-to-markdown, which markdown serializer
// uses) escapes `_ * \` [ ] …` to avoid accidental emphasis/links — so
// a saved `{billable_this_week}` comes back as `{billable\_this\_week}`.
// Inside an atom body we unescape these so the atom survives the
// round-trip. Braces are not in this set: serializers don't escape
// them, and an escaped brace inside a body is handled by the contract
// rule (only `\}` is a literal `}` in a string; `\{` ⇒ not an atom).
const ESCAPABLE = /[!-/:-@[-`|~]/;
function isEscaped(text: string, i: number): boolean {
  return text[i] === "\\" && i + 1 < text.length && ASCII_PUNCT.test(text[i + 1]);
}

/**
 * Parse every inline atom in a run of prose text.
 *
 * The caller is responsible for the "code is verbatim" contract rule:
 * only pass prose text (never inline-code / code-block content).
 */
export function parseInlineAtoms(text: string): InlineAtom[] {
  const out: InlineAtom[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    const ch = text[i];

    // An escaped punctuation char is literal and never opens an atom.
    if (isEscaped(text, i)) {
      i += 2;
      continue;
    }

    if (ch !== "{") {
      i += 1;
      continue;
    }

    // Candidate atom: scan to the first unescaped `}`. Any brace in
    // the body (escaped `\{`, or an unescaped `{`/extra `}`) ⇒ the
    // span is structure, not an atom (contract: no nesting; the only
    // brace exemption is `\}` = a literal `}` inside a string value).
    let j = i + 1;
    let sawBrace = false;
    let inner = "";
    let closed = -1;

    while (j < len) {
      const c = text[j];
      const n = text[j + 1];
      if (c === "\\" && n === "}") {
        // contract: a literal `}` is allowed inside a string value
        inner += "}";
        j += 2;
        continue;
      }
      if (c === "\\" && n === "{") {
        // a brace in the body ⇒ not an atom (contract)
        sawBrace = true;
        j += 2;
        continue;
      }
      if (c === "\\" && n !== undefined && ESCAPABLE.test(n)) {
        // markdown-serializer escape → unescape for round-trip
        inner += n;
        j += 2;
        continue;
      }
      if (c === "{") {
        sawBrace = true;
        j += 1;
        continue;
      }
      if (c === "}") {
        closed = j;
        break;
      }
      inner += c;
      j += 1;
    }

    if (closed === -1) {
      // We scanned to the end. No later opener can find an unescaped `}` either.
      break;
    }
    if (sawBrace) {
      // a brace in the body ⇒ structure, not an atom; skip the span
      i = closed + 1;
      continue;
    }

    if (isValue(inner)) out.push({ kind: "value", start: i, end: closed + 1 });
    // Whether it matched or not, the `{…}` span had no nested braces,
    // so there is nothing else to find inside it.
    i = closed + 1;
  }

  return out;
}

function isValue(inner: string): boolean {
  const colon = inner.indexOf(":");
  if (colon === -1 || !IDENT.test(inner.slice(0, colon).trim())) return false;
  const value = inner.slice(colon + 1).trim();
  // Only scalar key/value captures are decorated. Lists stay ordinary prose.
  return value.length > 0 && !value.startsWith("[");
}
