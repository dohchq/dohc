// Each interior page is a short quote or an illustration. Only the editor
// knows where the quote came from. Keep the handoff a positive list of fields.
export const pageCount = 6;
export const limits = { title: 42, text: 140, dedication: 80 };
export const inks = ["Ember", "Lagoon", "Orchid"];
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
const words = new Intl.Segmenter(undefined, { granularity: "word" });
export const chars = (s) => Array.from(graphemes.segment(s), (part) => part.segment);
export const tidy = (s) => s.replace(/\s+/gu, " ").trim();
export const number = (i) => String(i).padStart(2, "0");

function isoDate(s) {
  const date = s.match(/(?<!\d)\d{4}-\d\d-\d\d(?!\d)/)?.[0];
  if (!date) return "";
  const day = new Date(date + "T00:00:00Z");
  return Number.isFinite(day.valueOf()) && day.toISOString().startsWith(date) ? date : "";
}

// Preserve every part of long sentences. Prefer breaks between words, and
// never split an emoji or a combining mark at the edge of the page.
function* pieces(text) {
  if (text.length <= limits.text) {
    yield text;
    return;
  }
  const letters = chars(text);
  for (let start = 0; start < letters.length;) {
    let end = Math.min(letters.length, start + limits.text);
    if (end < letters.length) {
      for (let i = end; i > start + limits.text / 2; i--) {
        if (letters[i] === " ") {
          end = i;
          break;
        }
      }
    }
    const piece = letters.slice(start, end).join("").trim();
    if (piece) yield piece;
    start = end;
    if (letters[start] === " ") start++;
  }
}

function plain(line) {
  return tidy(
    line
      .replace(/^\s*(?:>\s*)*(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?)?/, "")
      .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
      .replace(/\[\[([^\]]+?)\]\]/g, "$1")
      .replace(/\*\*|__|~~|`/g, "")
      .replace(/^[*_-]{3,}$/, ""),
  );
}

function* readNote({ name, text }) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n?|\n/);
  let start = 0;
  let date = isoDate(name);
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((s, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(s));
    if (end >= 0) {
      const field = lines.slice(1, end).find((s) => /^date:/i.test(s));
      date = isoDate(field ?? "") || date;
      start = end + 1;
    }
  }
  const baseDate = date;
  const sections = [];
  let fence = "";
  let comment = false;
  for (let i = start; i < lines.length; i++) {
    let row = lines[i].trim();
    if (fence) {
      if (row.startsWith(fence) && !row.replaceAll(fence[0], "")) fence = "";
      continue;
    }
    if (!comment) {
      fence = row.match(/^(?:`{3,}|~{3,})/)?.[0] ?? "";
      if (fence) continue;
    }
    if (comment) {
      if (!row.includes("-->")) continue;
      row = row.slice(row.indexOf("-->") + 3);
      comment = false;
    }
    row = row.replace(/<!--.*?-->/g, "");
    if (row.includes("<!--")) {
      comment = true;
      row = row.slice(0, row.indexOf("<!--"));
    }
    if (!row || /^\[[^\]]+\]:/.test(row)) continue;
    const heading = row.match(/^(#{1,6})\s+(.*)/);
    if (heading) {
      const depth = heading[1].length - 1;
      sections.length = Math.min(depth, sections.length);
      date = isoDate(heading[2]) || sections.at(-1) || baseDate;
      sections[depth] = date;
      continue;
    }
    const stamp = row.match(/^\[?(\d{4}-\d\d-\d\d)\]?(?:[\s:—–]+|$)/);
    if (stamp && isoDate(stamp[1])) {
      date = stamp[1];
      row = row.slice(stamp[0].length);
    }
    const line = plain(row);
    if (!line) continue;
    for (const { segment } of sentences.segment(line)) {
      for (const text of pieces(segment.trim())) {
        if (/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(text)) {
          yield { file: name, line: i + 1, date, text };
        }
      }
    }
  }
}

const skip = new Set(
  (
    "about after again also always another around back been before both came come could down each " +
    "even every first from going good have here into just last like made make many more most much " +
    "never once only other over really said same some still such than that their them then there " +
    "these they this those through time today very want well went were what when where which while " +
    "will with would your"
  ).split(" "),
);
const lower = (s) => s.normalize("NFC").toLowerCase();

function terms(text) {
  return new Set(
    Array.from(words.segment(lower(text)))
      .filter((part) => part.isWordLike)
      .map((part) => part.segment)
      .filter(
        (term) =>
          !skip.has(term) &&
          term.length <= 28 &&
          ((term.length >= 4 && /^\p{L}+$/u.test(term)) ||
            /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u.test(term)),
      ),
  );
}

export function archive(notes) {
  const passages = notes.flatMap((note) => [...readNote(note)]);
  passages.sort((a, b) => {
    if (a.date === b.date) return 0;
    return (a.date || "~") < (b.date || "~") ? -1 : 1;
  });
  const byWord = new Map();
  for (const passage of passages) {
    for (const term of terms(passage.text)) {
      if (!byWord.has(term)) byWord.set(term, []);
      byWord.get(term).push(passage);
    }
  }
  // Six mentions in six entries beat six mentions on the same day.
  const topics = [];
  for (const [term, hits] of byWord) {
    if (hits.length < 2) continue;
    const span = new Set(hits.map((p) => p.date || p.file)).size;
    topics.push({ term, hits, span });
  }
  topics.sort((a, b) => b.span - a.span || b.hits.length - a.hits.length);
  return { passages, topics: topics.slice(0, 6) };
}

export function find(passages, query) {
  const match = lower(tidy(query));
  return passages.filter((p) => lower(p.text).includes(match) || p.date.includes(match));
}

export function leaf(passage) {
  return { text: passage?.text ?? "", date: passage?.date ?? "", source: passage };
}

// Sample the whole span, not just the first day. Prefer one excerpt per
// day (or undated file) before filling any remaining spaces.
export function select(hits) {
  const seen = new Set();
  const pool = hits.filter(({ text }) => {
    const key = lower(text);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  function spread(rows, count) {
    if (rows.length <= count) return rows;
    if (count === 1) return [rows[Math.floor(rows.length / 2)]];
    return Array.from(
      { length: count },
      (_, i) => rows[Math.round((i * (rows.length - 1)) / (count - 1))],
    );
  }
  const days = new Map();
  for (const row of pool) {
    const key = row.date || row.file;
    if (!days.has(key)) days.set(key, row);
  }
  const chosen = new Set(spread([...days.values()], pageCount));
  if (chosen.size < pageCount) {
    const rest = pool.filter((p) => !chosen.has(p));
    for (const p of spread(rest, pageCount - chosen.size)) chosen.add(p);
  }
  const selection = pool.filter((p) => chosen.has(p));
  return Array.from({ length: pageCount }, (_, i) => leaf(selection[i]));
}

export function firstEdition({ passages, topics }) {
  const topic = topics.find((t) => t.hits.length >= pageCount);
  return {
    title: topic?.term ?? topics[0]?.term ?? "Second Look",
    dedication: "",
    ink: inks[0],
    dates: true,
    pages: select(topic?.hits ?? passages),
  };
}

// Quote Markdown punctuation so notes containing images, HTML or links
// can't turn into active markup on someone else's page.
const quote = (s) => tidy(s).replace(/[\\`*_{}[\]()<>!~&|#]/g, "\\$&");
const unquote = (s) => s.replace(/\\(.)/gu, "$1");

export function markdown(book) {
  const parts = [`# ${quote(book.title)}`, `*Second Look · ${book.ink}*`];
  book.pages.forEach((p, i) => {
    if (!tidy(p.text)) return;
    const when = book.dates && p.date ? ` · ${p.date}` : "";
    parts.push(`## ${number(i + 1)}${when}`, `> ${quote(p.text)}`);
  });
  if (tidy(book.dedication)) parts.push("## Back cover", `> ${quote(book.dedication)}`);
  return parts.join("\n\n") + "\n";
}

// A dohc page treats a plain-text paste as literal text. Copying those
// paragraphs back out adds one layer of Markdown escapes and references.
// Between angle brackets, even the @ and dots in an address can be
// numeric references. Decode once so a literal reference stays literal.
const pageEscapes = { amp: "&", lt: "<", gt: ">" };
function fromPage(line) {
  return line.replace(/\\([\\#])|&(?:(amp|lt|gt)|#(\d{2,3}));/g, (match, mark, name, code) => {
    if (mark) return mark;
    if (name) return pageEscapes[name];
    const ascii = Number(code);
    return ascii >= 32 && ascii <= 126 ? String.fromCharCode(ascii) : match;
  });
}

// Accept only a complete edition. A partial match must not quietly throw
// away the rest of someone's ordinary journal when they paste it.
export function reopen(text) {
  let lines = text
    .trim()
    .split(/\r?\n/)
    .filter((s) => s.trim());
  if (lines[0]?.startsWith("\\# ") && lines[1]?.startsWith("&#42;Second Look · "))
    lines = lines.map(fromPage);
  const ink = inks.find((name) => lines[1] === `*Second Look · ${name}*`);
  if (!ink || !lines[0]?.startsWith("# ")) return null;
  const title = unquote(lines[0].slice(2));
  if (!title.trim() || chars(title).length > limits.title) return null;
  const pages = Array.from({ length: pageCount }, () => leaf());
  let dedication = "";
  for (let i = 2; i < lines.length; i += 2) {
    if (!lines[i + 1]?.startsWith("> ")) return null;
    const body = unquote(lines[i + 1].slice(2));
    if (lines[i] === "## Back cover" && !dedication) {
      if (chars(body).length > limits.dedication) return null;
      dedication = body;
    } else {
      const header = lines[i].match(/^## 0([1-6])(?: · (\d{4}-\d\d-\d\d))?$/);
      if (!header || chars(body).length > limits.text) return null;
      const page = pages[Number(header[1]) - 1];
      if (page.text || (header[2] && !isoDate(header[2]))) return null;
      page.text = body;
      page.date = header[2] ?? "";
    }
  }
  return { title, dedication, ink, dates: true, pages };
}
