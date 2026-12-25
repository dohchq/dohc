//! Whether text dohc joined from two sides holds both changes whole.

use std::collections::HashMap;

use crate::collections::is_frontmatter_delimiter;
use crate::merge::{Hunk, MAX_MERGE_LINES, align, combine, hunks, touches};

/// Whether `joined` is exactly what `own` and `other` each changed in `base`,
/// and the two changed different words. They changed the same words when both
/// replace or remove a word, or add words at one place, unless each adds whole
/// lines or whole sentences there. Where words are written without spaces,
/// changes that touch count too. A table row and an indented line count whole,
/// and so does every line of a note with code or front matter. Both sides
/// making the same change agree, so there is nothing to ask. Texts that take
/// too much work to compare don't pass, and neither does a join that brings
/// back a word one side removed.
pub fn holds_both_changes(base: &str, own: &str, other: &str, joined: &str) -> bool {
    let whole_lines = [base, own, other].iter().any(|text| {
        let first = text.split_inclusive('\n').next();
        text.contains("```") || text.contains("~~~") || first.is_some_and(is_frontmatter_delimiter)
    });
    // One line end at the end of the text says nothing.
    let texts = [base, own, other, joined];
    let texts = texts.map(|text| format!("{}\n", text.strip_suffix('\n').unwrap_or(text)));
    let [base, own, other, joined] = &texts;
    let [base, own, other] =
        [base, own, other].map(|text| text.split_inclusive('\n').collect::<Vec<_>>());
    let mut work = 2 * MAX_MERGE_LINES * MAX_MERGE_LINES;
    // Which side's text comes first where both add is up to the join.
    let both = |before: &[&[&str]], one: &[_], two: &[_]| {
        let at = before
            .iter()
            .copied()
            .flatten()
            .map(|word| word.len())
            .sum::<usize>();
        let one_first = [one, two].concat();
        let rest = joined.get(at..).unwrap_or_default();
        match rest.starts_with(&one_first.concat()) {
            true => one_first,
            false => [two, one].concat(),
        }
    };
    let [Some(ours), Some(theirs)] = [&own, &other].map(|side| changes(&base, side, &mut work))
    else {
        return false;
    };
    let written = combine(&base, ours, theirs, &touches, &mut |sides| {
        let [above, had, one, two] = sides;
        let whole = |line: &&str| line.starts_with(['|', '\t']) || line.starts_with("    ");
        if whole_lines || [had, one, two].concat().iter().any(whole) {
            return None;
        }
        if had.is_empty() {
            return Some(both(&[above], one, two));
        }
        let [had, one, two] = [had, one, two].map(words);
        let ours = changes(&had, &one, &mut work)?;
        let theirs = changes(&had, &two, &mut work)?;
        let unspaced_at = |at: usize| {
            had[at - 1..]
                .iter()
                .take(2)
                .any(|word| word.contains(unspaced))
        };
        let touch = |left: &Hunk<'_, '_>, right: &Hunk<'_, '_>| {
            touches(left, right) || left.base_end == right.base_start && unspaced_at(left.base_end)
        };
        combine(&had, ours, theirs, &touch, &mut |[
            before,
            had,
            one,
            two,
        ]| {
            let ends = |text: &&[&str]| text.concat().ends_with(['.', '!', '?']);
            (had.is_empty() && [before, one, two].iter().all(ends))
                .then(|| both(&[above, before], one, two))
        })
    });
    written.is_some_and(|written| written.concat() == *joined)
        && nothing_comes_back([&base, &own, &other, &[joined]])
}

/// Whether the last text has each word as often as both changes to the first
/// one say. One side can move a word that the other removes, and then the join
/// has it again.
fn nothing_comes_back(texts: [&[&str]; 4]) -> bool {
    let mut counts = HashMap::<&str, [isize; 4]>::new();
    for (text, lines) in texts.into_iter().enumerate() {
        for word in words(lines) {
            let word = word.trim_matches(|letter: char| !letter.is_alphanumeric());
            counts.entry(word).or_default()[text] += 1;
        }
    }
    counts.remove("");
    counts.into_values().all(|[base, own, other, joined]| {
        joined == own + other - base || joined == own && own == other
    })
}

/// What `side` changes in `base`, if there is enough `work` left to find out.
fn changes<'a, 'text>(
    base: &[&str],
    side: &'a [&'text str],
    work: &mut usize,
) -> Option<Vec<Hunk<'a, 'text>>> {
    *work = work.checked_sub(base.len() * side.len())?;
    let pairs = align(base, side, &vec![false; base.len()]);
    Some(hunks(base, side, &pairs))
}

/// The words of `lines`, each with the space before it. A line's end is a word,
/// and so is each character where words are written without spaces.
fn words<'text>(lines: &[&'text str]) -> Vec<&'text str> {
    let mut words = Vec::new();
    for line in lines {
        let mut start = 0;
        for ((at, left), right) in line.char_indices().zip(line.chars().skip(1)) {
            if unspaced(left) || !left.is_whitespace() && (right.is_whitespace() || unspaced(right))
            {
                let end = at + left.len_utf8();
                words.push(&line[start..end]);
                start = end;
            }
        }
        words.push(&line[start..]);
    }
    words
}

/// Whether the script of `letter` puts no spaces between words: Thai, Lao,
/// Burmese, Khmer, Japanese and Chinese.
fn unspaced(letter: char) -> bool {
    matches!(u32::from(letter), 0xe00..=0xeff | 0x1000..=0x109f | 0x1780..=0x17ff
        | 0x3000..=0x30ff | 0x3400..=0x9fff | 0xf900..=0xfaff | 0xff00..=0xffef
        | 0x20000..=0x3ffff)
}

#[cfg(test)]
mod tests {
    use super::holds_both_changes;

    fn quiet(base: &str, own: &str, other: &str, joined: &str) -> bool {
        let quiet = holds_both_changes(base, own, other, joined);
        assert_eq!(
            quiet,
            holds_both_changes(base, other, own, joined),
            "{joined}"
        );
        quiet
    }

    #[test]
    fn changes_of_other_words_are_quiet() {
        for (base, own, other, joined) in [
            (
                "Meet at nine by the gate.",
                "Meet at ten by the gate.",
                "Meet at nine by the station.",
                "Meet at ten by the station.",
            ),
            (
                "Dinner is at seven.",
                "Dinner is at seven. Ana brings snacks.",
                "Dinner is at seven. Bo drives.",
                "Dinner is at seven. Bo drives. Ana brings snacks.",
            ),
            (
                "# Trip to Rome\n\nMay.",
                "# Trip to Lisbon\n\nMay.",
                "# Weekend in Rome\n\nMay.",
                "# Weekend in Lisbon\n\nMay.",
            ),
            (
                "- Milk\n- Rice\n",
                "- Milk\n- Rice\n- Eggs\n",
                "- Milk\n- Rice\n- Bread\n",
                "- Milk\n- Rice\n- Eggs\n- Bread\n",
            ),
            (
                "- [ ] Book flight\n- [ ] Pack",
                "- [x] Book flight\n- [ ] Pack",
                "- [ ] Book the early flight\n- [ ] Pack",
                "- [x] Book the early flight\n- [ ] Pack",
            ),
            (
                "# Plan\n\nOne.\n\nTwo.\n\nThree.",
                "# Plan\n\nOne.\n\nTwo, mine.\n\nThree.",
                "# Plan for May\n\nOne.\n\nTwo.\n\nThree, saved.",
                "# Plan for May\n\nOne.\n\nTwo, mine.\n\nThree, saved.",
            ),
            (
                "| Hotel | 120 |\n| --- | --- |\n| Train | 80 |",
                "| Hotel | 135 |\n| --- | --- |\n| Train | 80 |",
                "| Hotel | 120 |\n| --- | --- |\n| Train | 85 |",
                "| Hotel | 135 |\n| --- | --- |\n| Train | 85 |",
            ),
            (
                "Bring a big suitcase.",
                "Bring a **big** suitcase.",
                "Bring a big bag.",
                "Bring a **big** bag.",
            ),
            (
                "\u{6211}\u{4eec}\u{4e5d}\u{70b9}\u{5728}\u{95e8}\u{53e3}\u{89c1}",
                "\u{6211}\u{4eec}\u{5341}\u{70b9}\u{5728}\u{95e8}\u{53e3}\u{89c1}",
                "\u{6211}\u{4eec}\u{4e5d}\u{70b9}\u{5728}\u{8f66}\u{7ad9}\u{89c1}",
                "\u{6211}\u{4eec}\u{5341}\u{70b9}\u{5728}\u{8f66}\u{7ad9}\u{89c1}",
            ),
        ] {
            assert!(quiet(base, own, other, joined), "{joined}");
        }
    }

    #[test]
    fn changes_of_the_same_words_and_text_nobody_wrote_ask() {
        for (base, own, other, joined) in [
            (
                "Bring a big suitcase.",
                "Bring a small bag.",
                "Bring a large backpack.",
                "Bring a small baglarge backpack.",
            ),
            (
                "Bring a big suitcase.",
                "Bring a small suitcase.",
                "Bring a large suitcase.",
                "Bring a small large suitcase.",
            ),
            (
                "- Buy milk",
                "- Buy oat milk",
                "- Buy two pints of milk",
                "- Buy oat two pints of milk",
            ),
            (
                "- Buy milk",
                "- Buy oat milk",
                "- Buy two pints of milk",
                "- Buy two pints of oat milk",
            ),
            (
                "| Hotel | 120 |",
                "| Hotel | 135 |",
                "| Hotel | 99 |",
                "| Hotel | 3599 |",
            ),
            ("# Rome", "## Rome", "### Rome", "## Rome"),
            ("- [ ] Pack", "- [x] Pack", "- [X] Pack", "- [x] Pack"),
            (
                "[Map](https://a.example)",
                "[Map](https://b.example)",
                "[Map](https://c.example)",
                "[Map](https://c.example)",
            ),
            (
                "One.\n\nTwo.",
                "One, mine.\n\nTwo.",
                "One.\n\nTwo, saved.",
                "One.\n\nTwo, saved.",
            ),
            (
                "One.\n\nTwo.",
                "One, mine.\n\nTwo.",
                "One.\n\nTwo, saved.",
                "One, mine.\nTwo, saved.",
            ),
            ("Pay.", "Pay now.", "Pay now.", "Pay now. now."),
            // Both add at the end, one of them a word that is there already.
            (
                "Buy tea and milk",
                "Buy tea and milk or oat milk",
                "Buy tea and milk today",
                "Buy tea and milk or oat milk today",
            ),
            // Characters that touch, in a script without spaces.
            (
                "\u{6211}\u{4eec}\u{4e5d}\u{70b9}\u{89c1}",
                "\u{6211}\u{4eec}\u{5341}\u{70b9}\u{89c1}",
                "\u{6211}\u{4eec}\u{4e5d}\u{5206}\u{89c1}",
                "\u{6211}\u{4eec}\u{5341}\u{5206}\u{89c1}",
            ),
        ] {
            assert!(!quiet(base, own, other, joined), "{joined}");
        }
    }

    /// Outside a table's padding, whitespace is text like any other.
    #[test]
    fn a_join_that_moves_whitespace_asks() {
        let mut quietly = Vec::new();
        for (base, own, other, joined) in [
            // A table padded again, line ends, and blank lines at the end.
            (
                "| Hotel | 120 |\n| --- | --- |\n| Train | 80 |",
                "| Hotel | 135 |\n| --- | --- |\n| Train | 80 |",
                "| Hotel | 120 |\n| --- | --- |\n| Train | 85 |",
                "| Hotel | 135 |\n| ----- | --- |\n| Train | 85  |",
            ),
            (
                "One.\r\n\r\nTwo.\r\n",
                "One, a.\r\n\r\nTwo.\r\n",
                "One.\r\n\r\nTwo, b.\r\n",
                "One, a.\n\nTwo, b.\n",
            ),
            (
                "One.\n\nTwo.\n\n",
                "One, a.\n\nTwo.\n\n",
                "One.\n\nTwo, b.\n\n",
                "One, a.\n\nTwo, b.\n",
            ),
            // Two indents of one line of code, added up.
            (
                "```\nif a:\n    b\n```\n",
                "```\nif a:\n      b\n```\n",
                "```\nif a:\n        b\n```\n",
                "```\nif a:\n          b\n```\n",
            ),
            // One side's unindent is lost, in code and in front matter.
            (
                "```py\nif a:\n    b\n    c\n```\n",
                "```py\nif a:\n    b\nc\n```\n",
                "```py\nif a:\n    d\n    c\n```\n",
                "```py\nif a:\n    d\n    c\n```\n",
            ),
            (
                "---\na:\n  b: 1\n  c: 1\n---\n",
                "---\na:\n  b: 1\nc: 1\n---\n",
                "---\na:\n  b: 2\n  c: 1\n---\n",
                "---\na:\n  b: 2\n  c: 1\n---\n",
            ),
            // An item's level is lost.
            (
                "- a\n- b\n- c\n",
                "- a\n  - b\n- c\n",
                "- a\n- b\n- d\n",
                "- a\n- b\n- d\n",
            ),
            (
                "Run `a  b` at nine.",
                "Run `a  b` at ten.",
                "Go `a  b` at nine.",
                "Go `a b` at ten.",
            ),
            // Hyphens are a table's rule only in a table.
            (
                "```\n----\n```\n",
                "```\n-----\n```\n",
                "```\n------\n```\n",
                "```\n-------\n```\n",
            ),
            (
                "```\n| a | b |\n| --- | --- |\n```\n\nOne.\n\nTwo.\n",
                "```\n| a | b |\n| --- | --- |\n```\n\nOne, mine.\n\nTwo.\n",
                "```\n| a | b |\n| --- | --- |\n```\n\nOne.\n\nTwo, saved.\n",
                "```\n| a  | b |\n| ---- | --- |\n```\n\nOne, mine.\n\nTwo, saved.\n",
            ),
            (
                "| h |\n| --- |\n| `a  b` | 1 | 2 |",
                "| h |\n| --- |\n| `a  b` | 3 | 2 |",
                "| h |\n| --- |\n| `a  b` | 1 | 4 |",
                "| h |\n| --- |\n| `a b` | 3 | 4 |",
            ),
        ] {
            quietly.extend(quiet(base, own, other, joined).then_some(joined));
        }
        assert!(quietly.is_empty(), "{quietly:#?}");
    }

    /// Other words of one line of code or of a setting are still one line.
    #[test]
    fn both_changing_one_line_of_code_or_front_matter_asks() {
        for [start, end] in [
            ["```\n", "```\n"],
            ["- ~~~\n", "  ~~~\n"],
            ["---\n", "---\n"],
        ] {
            let text = |line: &str| format!("{start}{line}\nz: 1\n{end}\nEnd.\n");
            let [base, own, other, joined] = ["a: b c", "a: x c", "a: b y", "a: x y"].map(text);
            assert!(!quiet(&base, &own, &other, &joined), "{joined}");
            // Other lines of it are apart.
            let other = base.replace("z: 1", "z: 2");
            assert!(quiet(&base, &own, &other, &own.replace("z: 1", "z: 2")));
        }
    }

    /// One side moved what the other removed, so the join brings it back.
    #[test]
    fn a_join_that_brings_back_removed_words_asks() {
        for (base, own, other, joined) in [
            (
                "Pay Alice and Bob today.\n\nMay.",
                "Pay Bob and Alice today.\n\nMay.",
                "Pay Bob today.\n\nJune.",
                "Pay Bob and Alice today.\n\nJune.",
            ),
            (
                "- Milk\n- Rice\n- Eggs\n",
                "- Rice\n- Eggs\n- Milk\n",
                "- Rice\n- Eggs, six\n",
                "- Rice\n- Eggs, six\n- Milk\n",
            ),
            // To another line, and with a change.
            (
                "One. Call Ana.\n\nTwo.\n",
                "One.\n\nTwo. Call Ana today.\n",
                "One.\n\nTwo.\n\nThree.\n",
                "One.\n\nTwo. Call Ana today.\n\nThree.\n",
            ),
        ] {
            assert!(!quiet(base, own, other, joined), "{joined}");
        }
    }

    /// Text both add at one place can stand elsewhere too.
    #[test]
    fn where_both_add_is_what_counts() {
        let base = "- a\n- b\n\nEnd.\n\n- a\n- b\n- y\n- x\n";
        let [own, other] =
            ["- x\n", "- y\n"].map(|line| base.replacen("- b\n", &format!("- b\n{line}"), 1));
        for both in ["- x\n- y\n", "- y\n- x\n"] {
            let joined = base.replacen("- b\n", &format!("- b\n{both}"), 1);
            assert!(quiet(base, &own, &other, &joined), "{joined}");
        }
    }

    /// Both sides agree, so there is nothing to choose.
    #[test]
    fn one_change_made_on_both_sides_is_quiet() {
        let [base, same] = ["Do not go.", "Do go."];
        assert!(quiet(base, same, same, same));
        assert!(!quiet(base, same, same, "Do o."));
    }

    #[test]
    fn a_join_that_takes_too_much_work_to_compare_asks() {
        let words: String = (0..1_800).map(|n| format!("w{n} ")).collect();
        for (paragraphs, compared) in [(1, true), (100, false)] {
            let note =
                |[a, b, c, d]: [&str; 4]| format!("{a} {b} {words}{c} {d}\n\n").repeat(paragraphs);
            let [base, own, other, joined] = [
                ["a", "b", "c", "d"],
                ["x", "b", "c", "y"],
                ["a", "v", "w", "d"],
                ["x", "v", "w", "y"],
            ]
            .map(note);
            assert_eq!(quiet(&base, &own, &other, &joined), compared);
        }
    }
}
