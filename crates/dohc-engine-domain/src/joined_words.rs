//! Whether text dohc joined from two sides holds both changes whole.

use crate::collections::is_frontmatter_delimiter;
use crate::merge::{Hunk, MAX_MERGE_LINES, align, hunks, touches};

/// Begins each line of code and front matter, where every character counts.
const LITERAL: char = '\0';

/// Whether `joined` is exactly what `own` and `other` each changed in `base`,
/// and the two changed different words. They changed the same words when both
/// replace or remove a word, or add words at one place, unless each adds whole
/// lines or whole sentences there. Where words are written without spaces,
/// changes that touch count too, and in code and front matter so do two changes
/// of one line. Both sides making the same change agree, so there is nothing to
/// ask. Texts that take too much work to compare don't pass. Which side is
/// `own` makes no difference.
pub fn holds_both_changes(base: &str, own: &str, other: &str, joined: &str) -> bool {
    let [base, own, other, joined] = [base, own, other, joined].map(evened);
    let lines = |text| str::split_inclusive(text, '\n').collect::<Vec<_>>();
    let sides = [&lines(&own)[..], &lines(&other)];
    let mut work = 2 * MAX_MERGE_LINES * MAX_MERGE_LINES;
    let mut written = [String::new(), String::new()];
    write_both(&lines(&base), sides, false, &mut work, &mut written).is_some()
        && written.contains(&joined)
}

/// Write `base` with both sides' changes. Where both add at one place, the
/// first text has the first side's before the second's, and the second text
/// has them the other way around.
fn write_both(
    base: &[&str],
    sides: [&[&str]; 2],
    in_words: bool,
    work: &mut usize,
    written: &mut [String; 2],
) -> Option<()> {
    let mut changes = Vec::new();
    for (side, text) in sides.into_iter().enumerate() {
        let made = changes_of(base, text, work)?;
        changes.extend(made.into_iter().map(|hunk| (side, hunk)));
    }
    changes.sort_by_key(|(_, hunk)| (hunk.base_start, hunk.base_end));
    let write = |written: &mut [String; 2], first: &[&str], second: &[&str]| {
        written[0].extend(first.iter().chain(second).copied());
        written[1].extend(second.iter().chain(first).copied());
    };
    let mut at = 0;
    let mut rest = changes.into_iter().peekable();
    while let Some(first) = rest.next() {
        let mut group = vec![first];
        while let Some(next) = rest.next_if(|(side, next)| {
            group.iter().any(|(other, hunk)| {
                let beside = hunk.base_end == next.base_start && unspaced_at(base, next.base_start);
                side != other && (touches(hunk, next) || in_words && beside)
            })
        }) {
            group.push(next);
        }
        let from = group.iter().map(|(_, hunk)| hunk.base_start).min()?;
        let to = group.iter().map(|(_, hunk)| hunk.base_end).max()?;
        let had = &base[from..to];
        let [one, two] = [0, 1].map(|side| {
            let (mut text, mut at) = (Vec::new(), from);
            for (_, hunk) in group.iter().filter(|(of, _)| *of == side) {
                text.extend_from_slice(&base[at..hunk.base_start]);
                text.extend_from_slice(hunk.replacement);
                at = hunk.base_end;
            }
            text.extend_from_slice(&base[at..to]);
            text
        });
        write(written, &base[at..from], &[]);
        at = to;
        if one == two || two == had {
            write(written, &one, &[]);
        } else if one == had {
            write(written, &two, &[]);
        } else if [had, &one, &two]
            .iter()
            .any(|text| text.concat().contains(LITERAL))
        {
            return None;
        } else if from == to && (!in_words || whole_sentences(&base[..from], &one, &two)) {
            write(written, &one, &two);
        } else if in_words {
            return None;
        } else {
            let [had, one, two] = [had, &one, &two].map(<[&str]>::concat);
            let sides = [&words(&one)[..], &words(&two)];
            write_both(&words(&had), sides, true, work, written)?;
            continue;
        }
    }
    write(written, &base[at..], &[]);
    Some(())
}

/// What `side` changes in `base`, if there is enough `work` left to find out.
fn changes_of<'a, 'text>(
    base: &[&str],
    side: &'a [&'text str],
    work: &mut usize,
) -> Option<Vec<Hunk<'a, 'text>>> {
    let same = |(one, two): &(&&str, &&str)| one == two;
    let start = base.iter().zip(side).take_while(same).count();
    let (rows, columns) = (&base[start..], &side[start..]);
    let end = rows.iter().rev().zip(columns.iter().rev());
    let end = end.take_while(same).count();
    let [rows, columns] = [rows, columns].map(|part| &part[..part.len() - end]);
    *work = work.checked_sub(rows.len() * columns.len())?;
    let between = align(rows, columns, &vec![false; rows.len()]);
    let mut pairs: Vec<_> = (0..start)
        .map(|at| (at, at))
        .chain(between.iter().map(|(at, to)| (start + at, start + to)))
        .chain((1..=end).rev().map(|at| (base.len() - at, side.len() - at)))
        .collect();
    // Of two words that say the same, a change comes after the first.
    let mut next = (0, 0);
    for pair in &mut pairs {
        if base[next.0] == side[next.1] {
            *pair = next;
        }
        next = (pair.0 + 1, pair.1 + 1);
    }
    Some(hunks(base, side, &pairs))
}

/// `text` with each line of code and front matter marked, and each table's
/// columns and rule as narrow as they go. All other whitespace stays.
fn evened(text: &str) -> String {
    let lines: Vec<&str> = text.trim_end().lines().collect();
    let mut evened = String::with_capacity(text.len() + 1);
    let mut front_matter = lines
        .first()
        .is_some_and(|line| is_frontmatter_delimiter(line));
    let (mut fence, mut in_table) = (None::<&str>, false);
    for (at, line) in lines.iter().enumerate() {
        let literal = front_matter || fence.is_some();
        // A fence may begin in a list or a quote.
        let inner = line.trim_start_matches(|letter: char| {
            letter.is_whitespace()
                || letter == '>'
                || !literal && "-+*.)0123456789".contains(letter)
        });
        if front_matter {
            front_matter = at == 0 || !is_frontmatter_delimiter(line);
        } else if let Some(open) = fence {
            let rest = inner.trim_end().strip_prefix(open);
            fence =
                fence.filter(|_| rest.is_none_or(|rest| !rest.trim_matches(['`', '~']).is_empty()));
        } else {
            let (open, info) =
                inner.split_at(inner.len() - inner.trim_start_matches(['`', '~']).len());
            fence = (open.len() > 2 && !info.contains('`')).then_some(open);
        }
        let is_rule = |line: &str| {
            line.starts_with("| ")
                && line.contains('-')
                && line.trim_matches(['|', '-', ':', ' ']).is_empty()
        };
        in_table = !literal
            && line.starts_with('|')
            && (in_table || lines.get(at + 1).is_some_and(|next| is_rule(next)));
        if literal || fence.is_some() {
            evened.push(LITERAL);
        }
        let mut line = (*line).to_owned();
        if in_table {
            let cells = line.split('|').map(|cell| match cell.trim_end() {
                text if text.len() == cell.len() => text.to_owned(),
                text => format!("{text} "),
            });
            line = cells.collect::<Vec<_>>().join("|");
        }
        while in_table && is_rule(&line) && line.contains("----") {
            line = line.replace("----", "---");
        }
        evened.push_str(&line);
        evened.push('\n');
    }
    evened
}

/// The words of `text`, each with the space before it. A line's end is a word,
/// and so is each character where words are written without spaces.
fn words(text: &str) -> Vec<&str> {
    let (mut words, mut start) = (Vec::new(), 0);
    let (mut begun, mut whole) = (false, false);
    for (at, letter) in text.char_indices() {
        let space = letter.is_whitespace();
        if whole || begun && (space || unspaced(letter)) {
            words.push(&text[start..at]);
            (start, begun) = (at, false);
        }
        whole = letter == '\n' || !space && unspaced(letter);
        begun |= !space;
    }
    words.push(&text[start..]);
    words
}

/// Whether the script of `letter` puts no spaces between words: Thai, Lao,
/// Burmese, Khmer, Japanese and Chinese.
fn unspaced(letter: char) -> bool {
    matches!(u32::from(letter), 0xe00..=0xeff | 0x1000..=0x109f | 0x1780..=0x17ff
        | 0x3000..=0x30ff | 0x3400..=0x9fff | 0xf900..=0xfaff | 0xff00..=0xffef
        | 0x20000..=0x3ffff)
}

/// Whether the words before and after `at` may touch without a space.
fn unspaced_at(words: &[&str], at: usize) -> bool {
    at > 0
        && words[at - 1..]
            .iter()
            .take(2)
            .any(|word| word.contains(unspaced))
}

/// Whether both additions after `before` are whole sentences.
fn whole_sentences(before: &[&str], one: &[&str], two: &[&str]) -> bool {
    [before, one, two].iter().all(|words| {
        let last = words.last().unwrap_or(&"\n");
        let last = last.trim_end_matches(['"', '\'', ')', '*', '_', '\u{201d}', '\u{2019}']);
        last.ends_with([
            '\n', '.', '!', '?', '\u{2026}', '\u{3002}', '\u{ff01}', '\u{ff1f}',
        ])
    })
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
                "| Hotel | 135 |\n| ----- | --- |\n| Train | 85  |",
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

    /// Both sides agree, so there is nothing to choose.
    #[test]
    fn one_change_made_on_both_sides_is_quiet() {
        let [base, same] = ["Do not go.", "Do go."];
        assert!(quiet(base, same, same, same));
        assert!(!quiet(base, same, same, "Do o."));
    }

    #[test]
    fn a_join_that_takes_too_much_work_to_compare_asks() {
        // The lines and words both sides leave alone cost nothing.
        let file = |first: &str, last: &str| format!("{first}\n{}{last}", "line\n".repeat(20_000));
        assert!(quiet(
            &file("a", "z"),
            &file("b", "z"),
            &file("a", "y"),
            &file("b", "y")
        ));
        // One long paragraph is compared, and a hundred are not.
        let words: String = (0..1_800).map(|n| format!("w{n} ")).collect();
        let note = |paragraphs: usize, [a, b, c, d]: [&str; 4]| {
            format!("{a} {b} {words}{c} {d}\n\n").repeat(paragraphs)
        };
        for (paragraphs, compared) in [(1, true), (100, false)] {
            let texts = [
                ["a", "b", "c", "d"],
                ["x", "b", "c", "y"],
                ["a", "v", "w", "d"],
                ["x", "v", "w", "y"],
            ];
            let [base, own, other, joined] = texts.map(|ends| note(paragraphs, ends));
            assert_eq!(quiet(&base, &own, &other, &joined), compared);
        }
    }
}
